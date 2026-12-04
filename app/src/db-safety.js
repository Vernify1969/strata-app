import fs from "node:fs";
import path from "node:path";
import { newId } from "./ids.js";

export const SAFETY_SCHEMA_VERSION = 42;

const BOOKED_STAGES = "'approved','onsite','review0','review1','fix1','fix2','accepted','released'";

const MIGRATIONS = [
  {
    version: 30,
    name: "money_and_job_integrity",
    async up(db) {
      await db.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS database_backups (
          id TEXT PRIMARY KEY,
          path TEXT NOT NULL,
          created_at TEXT NOT NULL,
          bytes INTEGER NOT NULL
        );
      `);
      await db.exec(`
        CREATE TRIGGER IF NOT EXISTS payments_money_integrity_insert BEFORE INSERT ON payments
        BEGIN
          SELECT RAISE(ABORT, 'Payment amount must equal fee plus net, and cannot be negative.')
          WHERE NEW.amount_cents != NEW.fee_cents + NEW.net_cents
            OR NEW.amount_cents < 0 OR NEW.fee_cents < 0 OR NEW.net_cents < 0;
        END;
        CREATE TRIGGER IF NOT EXISTS payments_money_integrity_update BEFORE UPDATE ON payments
        BEGIN
          SELECT RAISE(ABORT, 'Payment amount must equal fee plus net, and cannot be negative.')
          WHERE NEW.amount_cents != NEW.fee_cents + NEW.net_cents
            OR NEW.amount_cents < 0 OR NEW.fee_cents < 0 OR NEW.net_cents < 0;
        END;
        CREATE TRIGGER IF NOT EXISTS payments_provider_integrity_insert BEFORE INSERT ON payments
        BEGIN
          SELECT RAISE(ABORT, 'A payment in progress must have a provider reference.')
          WHERE NEW.status IN ('requires_payment', 'requires_capture', 'succeeded')
            AND (NEW.provider_ref IS NULL OR NEW.provider_ref = '');
        END;
        CREATE TRIGGER IF NOT EXISTS payments_provider_integrity_update BEFORE UPDATE ON payments
        BEGIN
          SELECT RAISE(ABORT, 'A payment in progress must have a provider reference.')
          WHERE NEW.status IN ('requires_payment', 'requires_capture', 'succeeded')
            AND (NEW.provider_ref IS NULL OR NEW.provider_ref = '');
        END;
        CREATE TRIGGER IF NOT EXISTS jobs_booking_integrity_insert BEFORE INSERT ON jobs
        BEGIN
          SELECT RAISE(ABORT, 'This job stage needs a contractor and an approved quote.')
          WHERE NEW.stage IN (${BOOKED_STAGES})
            AND (NEW.awarded_quote_id IS NULL OR NEW.awarded_quote_id = ''
              OR NEW.contractor_user_id IS NULL OR NEW.contractor_user_id = '');
        END;
        CREATE TRIGGER IF NOT EXISTS jobs_booking_integrity_update BEFORE UPDATE ON jobs
        BEGIN
          SELECT RAISE(ABORT, 'This job stage needs a contractor and an approved quote.')
          WHERE NEW.stage IN (${BOOKED_STAGES})
            AND (NEW.awarded_quote_id IS NULL OR NEW.awarded_quote_id = ''
              OR NEW.contractor_user_id IS NULL OR NEW.contractor_user_id = '');
        END;
      `);
    },
    async down(db) {
      await db.exec(`
        DROP TRIGGER IF EXISTS payments_money_integrity_insert;
        DROP TRIGGER IF EXISTS payments_money_integrity_update;
        DROP TRIGGER IF EXISTS payments_provider_integrity_insert;
        DROP TRIGGER IF EXISTS payments_provider_integrity_update;
        DROP TRIGGER IF EXISTS jobs_booking_integrity_insert;
        DROP TRIGGER IF EXISTS jobs_booking_integrity_update;
        DROP TABLE IF EXISTS database_backups;
      `);
      await db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(30);
      await db.exec("PRAGMA user_version = 29");
    }
  },
  {
    version: 31,
    name: "building_maintenance_budget",
    async up(db) {
      const columns = (await db.prepare("PRAGMA table_info(buildings)").all()).map(row => row.name);
      if (!columns.includes("maintenance_budget_cents")) {
        await db.exec("ALTER TABLE buildings ADD COLUMN maintenance_budget_cents INTEGER");
      }
      if (!columns.includes("budget_year_starts_on")) {
        await db.exec("ALTER TABLE buildings ADD COLUMN budget_year_starts_on TEXT NOT NULL DEFAULT ''");
      }
    },
    async down(db) {
      /* SQLite cannot drop columns safely here; leave columns in place on rollback */
      await db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(31);
      await db.exec("PRAGMA user_version = 30");
    }
  },
  {
    version: 32,
    name: "contractor_cover_and_real_id",
    async up(db) {
      const docCols = (await db.prepare("PRAGMA table_info(contractor_documents)").all()).map(row => row.name);
      if (!docCols.includes("cover_millions")) {
        await db.exec("ALTER TABLE contractor_documents ADD COLUMN cover_millions INTEGER NOT NULL DEFAULT 0");
      }
      const settingsCols = (await db.prepare("PRAGMA table_info(platform_settings)").all()).map(row => row.name);
      if (!settingsCols.includes("real_id_enabled")) {
        await db.exec("ALTER TABLE platform_settings ADD COLUMN real_id_enabled INTEGER NOT NULL DEFAULT 0");
      }
      await db.prepare("UPDATE platform_settings SET min_cover_cents = 500000000 WHERE id = 'main' AND min_cover_cents = 2000000000").run();
    },
    async down(db) {
      await db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(32);
      await db.exec("PRAGMA user_version = 31");
    }
  },
  {
    version: 33,
    name: "push_deliveries_and_alert_schedule",
    async up(db) {
      const settingsCols = (await db.prepare("PRAGMA table_info(platform_settings)").all()).map(row => row.name);
      if (!settingsCols.includes("alert_schedule_approved")) {
        await db.exec("ALTER TABLE platform_settings ADD COLUMN alert_schedule_approved INTEGER NOT NULL DEFAULT 0");
      }
      await db.exec(`
        CREATE TABLE IF NOT EXISTS push_deliveries (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          subscription_id TEXT NOT NULL DEFAULT '',
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          quiet_skipped INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
      `);
    },
    async down(db) {
      await db.exec("DROP TABLE IF EXISTS push_deliveries");
      await db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(33);
      await db.exec("PRAGMA user_version = 32");
    }
  },
  {
    version: 34,
    name: "queued_pushes",
    async up(db) {
      await db.exec(`
        CREATE TABLE IF NOT EXISTS queued_pushes (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          deliver_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          sent_at TEXT NOT NULL DEFAULT ''
        );
      `);
    },
    async down(db) {
      await db.exec("DROP TABLE IF EXISTS queued_pushes");
      await db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(34);
      await db.exec("PRAGMA user_version = 33");
    }
  },
  {
    version: 35,
    name: "contractor_verification_18a",
    async up(db) {
      const docCols = (await db.prepare("PRAGMA table_info(contractor_documents)").all()).map(row => row.name);
      if (!docCols.includes("owner_submit_notified_at")) {
        await db.exec("ALTER TABLE contractor_documents ADD COLUMN owner_submit_notified_at TEXT NOT NULL DEFAULT ''");
      }
      if (!docCols.includes("owner_pending_reminded_at")) {
        await db.exec("ALTER TABLE contractor_documents ADD COLUMN owner_pending_reminded_at TEXT NOT NULL DEFAULT ''");
      }
      const jobCols = (await db.prepare("PRAGMA table_info(jobs)").all()).map(row => row.name);
      if (!jobCols.includes("compliance_review")) {
        await db.exec("ALTER TABLE jobs ADD COLUMN compliance_review INTEGER NOT NULL DEFAULT 0");
      }
      const buildingCols = (await db.prepare("PRAGMA table_info(buildings)").all()).map(row => row.name);
      if (!buildingCols.includes("min_insurance_millions")) {
        await db.exec("ALTER TABLE buildings ADD COLUMN min_insurance_millions INTEGER");
      }
      const settingsCols = (await db.prepare("PRAGMA table_info(platform_settings)").all()).map(row => row.name);
      if (!settingsCols.includes("trade_licence_rules")) {
        await db.exec("ALTER TABLE platform_settings ADD COLUMN trade_licence_rules TEXT NOT NULL DEFAULT '{}'");
      }
    },
    async down(db) {
      /* SQLite cannot drop columns safely on all deployments; restore from backup if needed. */
      await db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(35);
      await db.exec("PRAGMA user_version = 34");
    }
  },
  {
    version: 36,
    name: "budget_codes_18c",
    async up(db) {
      await db.exec(`CREATE TABLE IF NOT EXISTS budget_codes (
        id TEXT PRIMARY KEY,
        building_id TEXT NOT NULL,
        organisation_id TEXT NOT NULL,
        name TEXT NOT NULL,
        reference TEXT NOT NULL DEFAULT '',
        archived_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      )`);
      await db.exec("CREATE INDEX IF NOT EXISTS budget_codes_building ON budget_codes(building_id)");
      const jobCols = (await db.prepare("PRAGMA table_info(jobs)").all()).map(row => row.name);
      if (!jobCols.includes("budget_code_id")) {
        await db.exec("ALTER TABLE jobs ADD COLUMN budget_code_id TEXT NOT NULL DEFAULT ''");
      }
    },
    async down(db) {
      await db.exec("DROP TABLE IF EXISTS budget_codes");
      await db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(36);
      await db.exec("PRAGMA user_version = 35");
    }
  },
  {
    version: 37,
    name: "locations_assets_18d",
    async up(db) {
      await db.exec(`CREATE TABLE IF NOT EXISTS building_locations (
        id TEXT PRIMARY KEY,
        building_id TEXT NOT NULL,
        organisation_id TEXT NOT NULL,
        name TEXT NOT NULL,
        archived_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      )`);
      await db.exec("CREATE INDEX IF NOT EXISTS building_locations_building ON building_locations(building_id)");
      await db.exec(`CREATE TABLE IF NOT EXISTS building_assets (
        id TEXT PRIMARY KEY,
        building_id TEXT NOT NULL,
        organisation_id TEXT NOT NULL,
        asset_number TEXT NOT NULL,
        name TEXT NOT NULL,
        location_id TEXT NOT NULL DEFAULT '',
        make TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        serial_number TEXT NOT NULL DEFAULT '',
        install_on TEXT NOT NULL DEFAULT '',
        warranty_expires_on TEXT NOT NULL DEFAULT '',
        condition TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        archived_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      )`);
      await db.exec("CREATE UNIQUE INDEX IF NOT EXISTS building_assets_number ON building_assets(building_id, asset_number)");
      await db.exec("CREATE INDEX IF NOT EXISTS building_assets_building ON building_assets(building_id)");
      await db.exec(`CREATE TABLE IF NOT EXISTS building_asset_photos (
        id TEXT PRIMARY KEY,
        asset_id TEXT NOT NULL,
        stored_name TEXT NOT NULL,
        content_type TEXT NOT NULL,
        original_name TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      )`);
      await db.exec(`CREATE TABLE IF NOT EXISTS building_asset_documents (
        id TEXT PRIMARY KEY,
        asset_id TEXT NOT NULL,
        stored_name TEXT NOT NULL,
        content_type TEXT NOT NULL,
        original_name TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      )`);
      const buildingCols = (await db.prepare("PRAGMA table_info(buildings)").all()).map(row => row.name);
      if (!buildingCols.includes("asset_code")) {
        await db.exec("ALTER TABLE buildings ADD COLUMN asset_code TEXT NOT NULL DEFAULT ''");
      }
      const jobCols = (await db.prepare("PRAGMA table_info(jobs)").all()).map(row => row.name);
      if (!jobCols.includes("location_id")) {
        await db.exec("ALTER TABLE jobs ADD COLUMN location_id TEXT NOT NULL DEFAULT ''");
      }
      if (!jobCols.includes("asset_id")) {
        await db.exec("ALTER TABLE jobs ADD COLUMN asset_id TEXT NOT NULL DEFAULT ''");
      }
      const settingsCols = (await db.prepare("PRAGMA table_info(platform_settings)").all()).map(row => row.name);
      if (!settingsCols.includes("assets_enabled_property")) {
        await db.exec("ALTER TABLE platform_settings ADD COLUMN assets_enabled_property INTEGER NOT NULL DEFAULT 0");
      }
    },
    async down(db) {
      await db.exec("DROP TABLE IF EXISTS building_asset_documents");
      await db.exec("DROP TABLE IF EXISTS building_asset_photos");
      await db.exec("DROP TABLE IF EXISTS building_assets");
      await db.exec("DROP TABLE IF EXISTS building_locations");
      await db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(37);
      await db.exec("PRAGMA user_version = 36");
    }
  },
  {
    version: 38,
    name: "maintenance_plans",
    async up(db) {
      await db.exec(`CREATE TABLE IF NOT EXISTS maintenance_plans (
        id TEXT PRIMARY KEY,
        building_id TEXT NOT NULL,
        organisation_id TEXT NOT NULL,
        created_by TEXT NOT NULL,
        title TEXT NOT NULL,
        trade_id TEXT NOT NULL DEFAULT 'other',
        location_id TEXT NOT NULL DEFAULT '',
        asset_id TEXT NOT NULL DEFAULT '',
        interval_kind TEXT NOT NULL,
        interval_days INTEGER NOT NULL DEFAULT 0,
        first_due_on TEXT NOT NULL,
        next_due_on TEXT NOT NULL,
        prepare_days INTEGER NOT NULL DEFAULT 14,
        notes TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        paused_at TEXT NOT NULL DEFAULT '',
        archived_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      await db.exec("CREATE INDEX IF NOT EXISTS maintenance_plans_building ON maintenance_plans(building_id)");
      await db.exec(`CREATE TABLE IF NOT EXISTS maintenance_plan_runs (
        id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL,
        organisation_id TEXT NOT NULL,
        due_on TEXT NOT NULL,
        prepare_on TEXT NOT NULL,
        draft_job_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        notified_at TEXT NOT NULL DEFAULT '',
        last_error TEXT NOT NULL DEFAULT '',
        retry_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE(plan_id, due_on)
      )`);
      await db.exec("CREATE INDEX IF NOT EXISTS maintenance_plan_runs_plan ON maintenance_plan_runs(plan_id)");
      const jobCols = (await db.prepare("PRAGMA table_info(jobs)").all()).map(row => row.name);
      if (!jobCols.includes("maintenance_plan_id")) {
        await db.exec("ALTER TABLE jobs ADD COLUMN maintenance_plan_id TEXT NOT NULL DEFAULT ''");
      }
      if (!jobCols.includes("maintenance_run_id")) {
        await db.exec("ALTER TABLE jobs ADD COLUMN maintenance_run_id TEXT NOT NULL DEFAULT ''");
      }
    },
    async down(db) {
      await db.exec("DROP TABLE IF EXISTS maintenance_plan_runs");
      await db.exec("DROP TABLE IF EXISTS maintenance_plans");
      await db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(38);
      await db.exec("PRAGMA user_version = 37");
    }
  },
  {
    version: 39,
    name: "contractor_favourites_invites",
    async up(db) {
      await db.exec(`
        CREATE TABLE IF NOT EXISTS organisation_contractor_favourites (
          organisation_id TEXT NOT NULL,
          contractor_user_id TEXT NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (organisation_id, contractor_user_id)
        );
        CREATE INDEX IF NOT EXISTS org_favourites_contractor ON organisation_contractor_favourites(contractor_user_id);
        CREATE TABLE IF NOT EXISTS contractor_invitations (
          id TEXT PRIMARY KEY,
          organisation_id TEXT NOT NULL,
          building_id TEXT NOT NULL DEFAULT '',
          invited_by_user_id TEXT NOT NULL,
          email TEXT NOT NULL,
          invitee_name TEXT NOT NULL,
          trade_id TEXT NOT NULL DEFAULT 'other',
          mobile TEXT NOT NULL DEFAULT '',
          token_hash TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          contractor_user_id TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          accepted_at TEXT NOT NULL DEFAULT '',
          expires_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS contractor_invites_org ON contractor_invitations(organisation_id);
        CREATE INDEX IF NOT EXISTS contractor_invites_email ON contractor_invitations(email);
        CREATE TABLE IF NOT EXISTS contractor_invite_origins (
          contractor_user_id TEXT PRIMARY KEY,
          invitation_id TEXT NOT NULL,
          organisation_id TEXT NOT NULL,
          building_id TEXT NOT NULL DEFAULT '',
          invited_by_user_id TEXT NOT NULL,
          invited_at TEXT NOT NULL
        );
      `);
      const settingsCols = (await db.prepare("PRAGMA table_info(platform_settings)").all()).map(row => row.name);
      if (!settingsCols.includes("invited_commission_percent")) {
        await db.exec("ALTER TABLE platform_settings ADD COLUMN invited_commission_percent INTEGER NOT NULL DEFAULT 15");
      }
      const quoteCols = (await db.prepare("PRAGMA table_info(quotes)").all()).map(row => row.name);
      if (!quoteCols.includes("commission_percent")) {
        await db.exec("ALTER TABLE quotes ADD COLUMN commission_percent INTEGER");
      }
      const jobCols = (await db.prepare("PRAGMA table_info(jobs)").all()).map(row => row.name);
      if (!jobCols.includes("commission_percent")) {
        await db.exec("ALTER TABLE jobs ADD COLUMN commission_percent INTEGER");
      }
    },
    async down(db) {
      await db.exec("DROP TABLE IF EXISTS contractor_invite_origins");
      await db.exec("DROP TABLE IF EXISTS contractor_invitations");
      await db.exec("DROP TABLE IF EXISTS organisation_contractor_favourites");
      await db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(39);
      await db.exec("PRAGMA user_version = 38");
    }
  },
  {
    version: 40,
    name: "support_dashboard_owner_approvals",
    async up(db) {
      await db.exec(`
        CREATE TABLE IF NOT EXISTS support_enquiries (
          id TEXT PRIMARY KEY,
          reference_number TEXT NOT NULL UNIQUE,
          user_id TEXT NOT NULL,
          organisation_id TEXT NOT NULL,
          category TEXT NOT NULL,
          description TEXT NOT NULL,
          attachment_key TEXT NOT NULL DEFAULT '',
          attachment_name TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'open',
          owner_email_status TEXT NOT NULL DEFAULT 'pending',
          ack_email_status TEXT NOT NULL DEFAULT 'pending',
          owner_email_error TEXT NOT NULL DEFAULT '',
          ack_email_error TEXT NOT NULL DEFAULT '',
          owner_email_last_at TEXT NOT NULL DEFAULT '',
          ack_email_last_at TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          resolved_at TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS support_enquiries_status ON support_enquiries(status);
        CREATE TABLE IF NOT EXISTS property_owner_approvals (
          id TEXT PRIMARY KEY,
          organisation_id TEXT NOT NULL,
          building_id TEXT NOT NULL,
          job_id TEXT NOT NULL DEFAULT '',
          quote_id TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL,
          approved_amount_cents INTEGER,
          approved_on TEXT NOT NULL DEFAULT '',
          note TEXT NOT NULL DEFAULT '',
          evidence_key TEXT NOT NULL DEFAULT '',
          evidence_name TEXT NOT NULL DEFAULT '',
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS property_owner_approvals_building ON property_owner_approvals(building_id);
      `);
      const buildingCols = (await db.prepare("PRAGMA table_info(buildings)").all()).map(row => row.name);
      if (!buildingCols.includes("owner_standing_limit_cents")) {
        await db.exec("ALTER TABLE buildings ADD COLUMN owner_standing_limit_cents INTEGER");
      }
    },
    async down(db) {
      await db.exec("DROP TABLE IF EXISTS property_owner_approvals");
      await db.exec("DROP TABLE IF EXISTS support_enquiries");
      await db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(40);
      await db.exec("PRAGMA user_version = 39");
    }
  },
  {
    version: 41,
    name: "owner_approval_link_requests",
    async up(db) {
      await db.exec(`
        CREATE TABLE IF NOT EXISTS owner_approval_link_requests (
          id TEXT PRIMARY KEY,
          organisation_id TEXT NOT NULL,
          building_id TEXT NOT NULL,
          job_id TEXT NOT NULL,
          quote_id TEXT NOT NULL,
          approval_id TEXT NOT NULL,
          owner_email TEXT NOT NULL,
          owner_timezone TEXT NOT NULL DEFAULT '',
          token_hash TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL DEFAULT 'pending',
          expiry_days INTEGER NOT NULL DEFAULT 7,
          expires_at TEXT NOT NULL,
          reminder_sent_at TEXT NOT NULL DEFAULT '',
          last_sent_at TEXT NOT NULL DEFAULT '',
          send_count INTEGER NOT NULL DEFAULT 0,
          responded_at TEXT NOT NULL DEFAULT '',
          response_comment TEXT NOT NULL DEFAULT '',
          response_choice TEXT NOT NULL DEFAULT '',
          cancelled_at TEXT NOT NULL DEFAULT '',
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS owner_approval_link_job ON owner_approval_link_requests(job_id);
        CREATE INDEX IF NOT EXISTS owner_approval_link_quote ON owner_approval_link_requests(quote_id);
        CREATE INDEX IF NOT EXISTS owner_approval_link_status ON owner_approval_link_requests(status);
      `);
    },
    async down(db) {
      await db.exec("DROP TABLE IF EXISTS owner_approval_link_requests");
      await db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(41);
      await db.exec("PRAGMA user_version = 40");
    }
  },
  {
    version: 42,
    name: "chloe_governance_18i",
    async up(db) {
      const cols = (await db.prepare("PRAGMA table_info(platform_settings)").all()).map(row => row.name);
      if (!cols.includes("platform_ai_cap_cents")) {
        await db.exec("ALTER TABLE platform_settings ADD COLUMN platform_ai_cap_cents INTEGER NOT NULL DEFAULT 10000");
      }
      if (!cols.includes("org_ai_fair_use_enabled")) {
        await db.exec("ALTER TABLE platform_settings ADD COLUMN org_ai_fair_use_enabled INTEGER NOT NULL DEFAULT 0");
      }
      if (!cols.includes("org_ai_fair_use_cap_cents")) {
        await db.exec("ALTER TABLE platform_settings ADD COLUMN org_ai_fair_use_cap_cents INTEGER");
      }
      const srcCols = (await db.prepare("PRAGMA table_info(regulation_sources)").all()).map(row => row.name);
      if (!srcCols.includes("link_ok")) {
        await db.exec(`ALTER TABLE regulation_sources ADD COLUMN link_ok INTEGER NOT NULL DEFAULT 1;
          ALTER TABLE regulation_sources ADD COLUMN link_checked_at TEXT NOT NULL DEFAULT '';
          ALTER TABLE regulation_sources ADD COLUMN link_note TEXT NOT NULL DEFAULT '';
          ALTER TABLE regulation_sources ADD COLUMN link_body_hash TEXT NOT NULL DEFAULT '';
          ALTER TABLE regulation_sources ADD COLUMN link_changed INTEGER NOT NULL DEFAULT 0`);
      }
      const fbCols = (await db.prepare("PRAGMA table_info(ai_feedback)").all()).map(row => row.name);
      if (!fbCols.includes("message_excerpt")) {
        await db.exec("ALTER TABLE ai_feedback ADD COLUMN message_excerpt TEXT NOT NULL DEFAULT ''");
      }
      await db.exec(`
        CREATE TABLE IF NOT EXISTS ai_platform_spend_alerts (
          month TEXT NOT NULL,
          threshold INTEGER NOT NULL,
          sent_at TEXT NOT NULL,
          PRIMARY KEY (month, threshold)
        );
        CREATE TABLE IF NOT EXISTS ai_knowledge_entries (
          id TEXT PRIMARY KEY,
          question TEXT NOT NULL,
          answer TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          feedback_id TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          reviewed_at TEXT NOT NULL DEFAULT '',
          reviewed_by TEXT NOT NULL DEFAULT '',
          active INTEGER NOT NULL DEFAULT 0,
          undone INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS ai_knowledge_change_log (
          id TEXT PRIMARY KEY,
          entry_id TEXT NOT NULL,
          action TEXT NOT NULL,
          snapshot_question TEXT NOT NULL DEFAULT '',
          snapshot_answer TEXT NOT NULL DEFAULT '',
          actor_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          undone_at TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS ai_regression_runs (
          id TEXT PRIMARY KEY,
          ran_at TEXT NOT NULL,
          passed INTEGER NOT NULL,
          total INTEGER NOT NULL,
          failures_json TEXT NOT NULL DEFAULT '[]'
        );
        CREATE TABLE IF NOT EXISTS chloe_unanswered (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL DEFAULT '',
          message_redacted TEXT NOT NULL,
          created_at TEXT NOT NULL,
          resolved INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS ai_document_read_failures (
          id TEXT PRIMARY KEY,
          document_id TEXT NOT NULL,
          contractor_user_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          resolved INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS ai_decision_log (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          organisation_id TEXT NOT NULL DEFAULT '',
          helper TEXT NOT NULL,
          suggestion_excerpt TEXT NOT NULL,
          action TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS chloe_review_digest (
          day TEXT PRIMARY KEY,
          item_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
      `);
    },
    async down(db) {
      await db.exec(`
        DROP TABLE IF EXISTS chloe_review_digest;
        DROP TABLE IF EXISTS ai_decision_log;
        DROP TABLE IF EXISTS ai_document_read_failures;
        DROP TABLE IF EXISTS chloe_unanswered;
        DROP TABLE IF EXISTS ai_regression_runs;
        DROP TABLE IF EXISTS ai_knowledge_change_log;
        DROP TABLE IF EXISTS ai_knowledge_entries;
        DROP TABLE IF EXISTS ai_platform_spend_alerts;
      `);
      await db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(42);
      await db.exec("PRAGMA user_version = 41");
    }
  }
];

export async function withTransaction(db, fn) {
  await db.exec("BEGIN IMMEDIATE");
  try {
    const result = await fn();
    await db.exec("COMMIT");
    return result;
  } catch (err) {
    try { await db.exec("ROLLBACK"); } catch { /* the connection may already be unusable */ }
    throw err;
  }
}

export async function applyVersionedMigrations(db) {
  const version = Number((await db.prepare("PRAGMA user_version").get()).user_version || 0);
  for (const migration of MIGRATIONS) {
    if (version >= migration.version) continue;
    await withTransaction(db, async () => {
      await migration.up(db);
      await db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
        .run(migration.version, migration.name, new Date().toISOString());
      await db.exec(`PRAGMA user_version = ${migration.version}`);
    });
  }
}

export async function rollbackMigration(db, version) {
  const migration = MIGRATIONS.find(row => row.version === version);
  if (!migration) throw new Error("Unknown migration version " + version);
  await withTransaction(db, async () => {
    await migration.down(db);
  });
}

export async function backupDatabase(db, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  await db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const escaped = String(destPath).replace(/'/g, "''");
  await db.exec(`VACUUM INTO '${escaped}'`);
  const bytes = fs.statSync(destPath).size;
  const row = { id: newId(), path: destPath, created_at: new Date().toISOString(), bytes };
  try {
    await db.prepare("INSERT INTO database_backups (id, path, created_at, bytes) VALUES (?, ?, ?, ?)")
      .run(row.id, row.path, row.created_at, row.bytes);
  } catch {
    /* backup metadata table may not exist yet */
  }
  return row;
}

export function restoreDatabase(backupPath, livePath) {
  if (!fs.existsSync(backupPath)) throw new Error("Backup file is missing.");
  fs.mkdirSync(path.dirname(livePath), { recursive: true });
  fs.copyFileSync(backupPath, livePath);
  for (const suffix of ["-wal", "-shm"]) {
    try { fs.unlinkSync(livePath + suffix); } catch { /* no wal sidecar */ }
  }
}

export async function integrityTriggersPresent(db) {
  const names = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all())
    .map(row => row.name);
  return names.includes("payments_money_integrity_insert") && names.includes("jobs_booking_integrity_update");
}