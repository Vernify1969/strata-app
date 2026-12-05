import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { STARTING_POSTCODES } from "./area.js";
import { holidaysForDatabase } from "./holidays.js";
import { applyVersionedMigrations } from "./db-safety.js";

export async function openDatabase(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  await db.exec("PRAGMA foreign_keys = ON");
  await db.exec("PRAGMA journal_mode = WAL");
  await migrate(db);
  return db;
}

async function userVersion(db) {
  const row = await db.prepare("PRAGMA user_version").get();
  return Number(row.user_version || 0);
}

async function migrate(db) {
  const version = await userVersion(db);
  if (version < 1) {
    await db.exec(`
      CREATE TABLE organisations (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        world TEXT NOT NULL CHECK (world IN ('common', 'private', 'contractor', 'platform')),
        created_at TEXT NOT NULL
      );
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        organisation_id TEXT NOT NULL REFERENCES organisations(id),
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('building_manager', 'oc_manager', 'property_manager', 'contractor', 'platform_owner')),
        name TEXT NOT NULL,
        mobile TEXT NOT NULL DEFAULT '',
        business_name TEXT NOT NULL DEFAULT '',
        abn TEXT NOT NULL DEFAULT '',
        payment_method TEXT NOT NULL DEFAULT '',
        consent INTEGER NOT NULL DEFAULT 0,
        email_verified_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE email_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        purpose TEXT NOT NULL CHECK (purpose IN ('verify', 'reset')),
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE login_attempts (
        email TEXT PRIMARY KEY,
        failures INTEGER NOT NULL DEFAULT 0,
        locked_until TEXT
      );
      CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        organisation_id TEXT NOT NULL REFERENCES organisations(id),
        author_id TEXT NOT NULL REFERENCES users(id),
        author_name TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE privacy_requests (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        kind TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'Received',
        created_at TEXT NOT NULL
      );
      CREATE TABLE audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        actor_id TEXT,
        organisation_id TEXT,
        action TEXT NOT NULL,
        subject_type TEXT,
        subject_id TEXT,
        detail TEXT NOT NULL
      );
    `);
    await db.exec("PRAGMA user_version = 1");
  }
  if (await userVersion(db) < 2) {
    await db.exec(`
      CREATE TABLE regions (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        time_zone TEXT NOT NULL
      );
      CREATE TABLE public_holidays (
        region_id TEXT NOT NULL REFERENCES regions(id),
        day TEXT NOT NULL,
        name TEXT NOT NULL,
        PRIMARY KEY (region_id, day)
      );
      CREATE TABLE service_postcodes (
        postcode TEXT PRIMARY KEY
      );
      CREATE TABLE buildings (
        id TEXT PRIMARY KEY,
        organisation_id TEXT NOT NULL REFERENCES organisations(id),
        world TEXT NOT NULL CHECK (world IN ('common', 'private')),
        name TEXT NOT NULL,
        street_number TEXT NOT NULL,
        street TEXT NOT NULL,
        suburb TEXT NOT NULL,
        postcode TEXT NOT NULL,
        lat REAL,
        lng REAL,
        oc_plan TEXT NOT NULL DEFAULT '',
        quotes_wanted INTEGER NOT NULL DEFAULT 1,
        tier1_cents INTEGER NOT NULL DEFAULT 99900,
        tier1_quotes INTEGER NOT NULL DEFAULT 1,
        tier2_cents INTEGER NOT NULL DEFAULT 499900,
        tier2_quotes INTEGER NOT NULL DEFAULT 2,
        tier3_cents INTEGER NOT NULL DEFAULT 3000000,
        tier3_quotes INTEGER NOT NULL DEFAULT 3,
        tiers_confirmed INTEGER NOT NULL DEFAULT 0,
        open_time TEXT NOT NULL DEFAULT '08:00',
        close_time TEXT NOT NULL DEFAULT '17:00',
        weekends INTEGER NOT NULL DEFAULT 0,
        access_note TEXT NOT NULL DEFAULT '',
        capture_m INTEGER NOT NULL DEFAULT 150,
        archived INTEGER NOT NULL DEFAULT 0,
        region_id TEXT NOT NULL DEFAULT 'AU-VIC',
        created_at TEXT NOT NULL
      );
      CREATE INDEX buildings_org ON buildings(organisation_id);
      CREATE TABLE building_assignments (
        user_id TEXT NOT NULL REFERENCES users(id),
        building_id TEXT NOT NULL REFERENCES buildings(id),
        PRIMARY KEY (user_id, building_id)
      );
      CREATE TABLE waiting_places (
        id TEXT PRIMARY KEY,
        organisation_id TEXT NOT NULL REFERENCES organisations(id),
        user_id TEXT NOT NULL REFERENCES users(id),
        name TEXT NOT NULL,
        street_number TEXT NOT NULL,
        street TEXT NOT NULL,
        suburb TEXT NOT NULL,
        postcode TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    await db.prepare("INSERT INTO regions (id, name, time_zone) VALUES ('AU-VIC', 'Victoria', 'Australia/Melbourne')").run();
    const holiday = await db.prepare("INSERT INTO public_holidays (region_id, day, name) VALUES ('AU-VIC', ?, ?)");
    for (const row of holidaysForDatabase()) holiday.run(row.day, row.name);
    const postcode = await db.prepare("INSERT INTO service_postcodes (postcode) VALUES (?)");
    for (const code of STARTING_POSTCODES) postcode.run(code);
    await db.exec("PRAGMA user_version = 2");
  }
  if (await userVersion(db) < 3) {
    await db.exec(`
      ALTER TABLE users ADD COLUMN base_postcode TEXT NOT NULL DEFAULT '';
      ALTER TABLE users ADD COLUMN trades TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE users ADD COLUMN gst_registered INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE buildings ADD COLUMN dep_cap INTEGER;
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY,
        organisation_id TEXT NOT NULL REFERENCES organisations(id),
        building_id TEXT NOT NULL REFERENCES buildings(id),
        created_by TEXT NOT NULL REFERENCES users(id),
        title TEXT NOT NULL,
        area TEXT NOT NULL,
        trade_id TEXT NOT NULL,
        instructions TEXT NOT NULL DEFAULT '',
        urgency TEXT NOT NULL DEFAULT 'standard',
        stage TEXT NOT NULL DEFAULT 'open',
        approved_cents INTEGER,
        awarded_quote_id TEXT,
        contractor_user_id TEXT,
        needs_prepay INTEGER NOT NULL DEFAULT 0,
        pay_after INTEGER NOT NULL DEFAULT 1,
        quote_deadline TEXT,
        review_ends_at TEXT,
        fewer_reason TEXT NOT NULL DEFAULT '',
        owner_approval INTEGER NOT NULL DEFAULT 0,
        approvals TEXT NOT NULL DEFAULT '{}',
        payload TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX jobs_org ON jobs(organisation_id);
      CREATE INDEX jobs_building ON jobs(building_id);
      CREATE TABLE quotes (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id),
        contractor_user_id TEXT NOT NULL REFERENCES users(id),
        price_cents INTEGER NOT NULL,
        deposit_type TEXT NOT NULL DEFAULT 'none',
        deposit_cents INTEGER NOT NULL DEFAULT 0,
        start_date TEXT NOT NULL,
        start_time TEXT NOT NULL,
        duration TEXT NOT NULL DEFAULT '2h',
        scope TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        created_at TEXT NOT NULL
      );
      CREATE TABLE job_messages (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id),
        contractor_user_id TEXT NOT NULL,
        author_user_id TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE job_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL,
        at TEXT NOT NULL,
        actor_name TEXT NOT NULL,
        body TEXT NOT NULL
      );
    `);
    await db.exec("PRAGMA user_version = 3");
  }
  if (await userVersion(db) < 4) {
    await db.exec(`
      ALTER TABLE users ADD COLUMN stripe_account_id TEXT NOT NULL DEFAULT '';
      CREATE TABLE payments (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        organisation_id TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        fee_cents INTEGER NOT NULL,
        net_cents INTEGER NOT NULL,
        status TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        provider_ref TEXT NOT NULL,
        holder TEXT NOT NULL,
        failure_reason TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
    `);
    await db.exec("PRAGMA user_version = 4");
  }
  if (await userVersion(db) < 5) {
    await db.exec(`
      ALTER TABLE buildings ADD COLUMN emergency_emails TEXT NOT NULL DEFAULT '';
      CREATE TABLE places (
        id TEXT PRIMARY KEY,
        building_id TEXT NOT NULL REFERENCES buildings(id),
        organisation_id TEXT NOT NULL REFERENCES organisations(id),
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        level TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1,
        token TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      );
      CREATE TABLE reports (
        id TEXT PRIMARY KEY,
        building_id TEXT NOT NULL,
        organisation_id TEXT NOT NULL,
        place_id TEXT NOT NULL,
        reference TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        description TEXT NOT NULL,
        emergency INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'NEW',
        reporter_name TEXT NOT NULL DEFAULT '',
        reporter_contact TEXT NOT NULL DEFAULT '',
        idempotency_key TEXT,
        job_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX reports_idem ON reports(idempotency_key) WHERE idempotency_key IS NOT NULL;
      CREATE TABLE report_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        report_id TEXT NOT NULL,
        at TEXT NOT NULL,
        actor TEXT NOT NULL,
        body TEXT NOT NULL
      );
      CREATE TABLE report_photos (
        id TEXT PRIMARY KEY,
        report_id TEXT NOT NULL,
        stored_name TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    await db.exec("PRAGMA user_version = 5");
  }
  if (await userVersion(db) < 6) {
    await db.exec(`
      ALTER TABLE notes ADD COLUMN notice_on TEXT NOT NULL DEFAULT '';
      UPDATE notes SET notice_on = substr(created_at, 1, 10) WHERE notice_on = '';
      ALTER TABLE users ADD COLUMN preferences TEXT NOT NULL DEFAULT '{}';
      ALTER TABLE sessions ADD COLUMN label TEXT NOT NULL DEFAULT '';
      ALTER TABLE sessions ADD COLUMN last_seen_at TEXT NOT NULL DEFAULT '';
      ALTER TABLE sessions ADD COLUMN keep_signed_in INTEGER NOT NULL DEFAULT 0;
    `);
    await db.exec("PRAGMA user_version = 6");
  }
  if (await userVersion(db) < 7) {
    await db.exec(`
      ALTER TABLE payments ADD COLUMN released_at TEXT NOT NULL DEFAULT '';
      ALTER TABLE payments ADD COLUMN kind TEXT NOT NULL DEFAULT 'full';
      ALTER TABLE payments ADD COLUMN urgent_fee_cents INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE payments ADD COLUMN transfer_ref TEXT NOT NULL DEFAULT '';
      CREATE TABLE platform_settings (
        id TEXT PRIMARY KEY,
        commission_percent INTEGER NOT NULL,
        urgent_fee_cents INTEGER NOT NULL,
        apartment_fee_cents INTEGER NOT NULL,
        apartment_fee_enabled INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE contractor_documents (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        kind TEXT NOT NULL,
        stored_name TEXT NOT NULL,
        original_name TEXT NOT NULL,
        mime TEXT NOT NULL,
        declared INTEGER NOT NULL,
        declared_at TEXT NOT NULL,
        expiry_on TEXT NOT NULL,
        licence_number TEXT NOT NULL DEFAULT '',
        suggested_expiry TEXT NOT NULL DEFAULT '',
        suggested_number TEXT NOT NULL DEFAULT '',
        suggested_kind TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE TABLE document_alerts (
        document_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        days_before INTEGER NOT NULL,
        sent_at TEXT NOT NULL,
        PRIMARY KEY (document_id, user_id, days_before)
      );
      CREATE TABLE notifications (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        read_at TEXT
      );
    `);
    await db.exec("PRAGMA user_version = 7");
  }
  if (await userVersion(db) < 8) {
    await db.exec(`
      ALTER TABLE reports ADD COLUMN unit_number TEXT NOT NULL DEFAULT '';
    `);
    await db.exec("PRAGMA user_version = 8");
  }
  if (await userVersion(db) < 9) {
    const columns = await db.prepare("PRAGMA table_info(public_holidays)").all();
    if (!columns.some(column => column.name === "note")) {
      await db.exec("ALTER TABLE public_holidays ADD COLUMN note TEXT NOT NULL DEFAULT ''");
    }
    await db.prepare("DELETE FROM public_holidays WHERE region_id = 'AU-VIC'").run();
    const holiday = await db.prepare("INSERT INTO public_holidays (region_id, day, name, note) VALUES ('AU-VIC', ?, ?, ?)");
    for (const row of holidaysForDatabase()) holiday.run(row.day, row.name, row.note);
    await db.exec("PRAGMA user_version = 9");
  }
  if (await userVersion(db) < 10) {
    await db.exec(`
      ALTER TABLE platform_settings ADD COLUMN deposit_hours INTEGER NOT NULL DEFAULT 48;
      ALTER TABLE platform_settings ADD COLUMN urgent_deposit_hours INTEGER NOT NULL DEFAULT 12;
      ALTER TABLE jobs ADD COLUMN deposit_due_at TEXT NOT NULL DEFAULT '';
      ALTER TABLE jobs ADD COLUMN deposit_reminded_at TEXT NOT NULL DEFAULT '';
      ALTER TABLE payments ADD COLUMN funds_confirmed_at TEXT NOT NULL DEFAULT '';
    `);
    await db.exec("PRAGMA user_version = 10");
  }
  if (await userVersion(db) < 11) {
    await db.exec(`
      ALTER TABLE payments ADD COLUMN authorize_expires_at TEXT NOT NULL DEFAULT '';
      ALTER TABLE payments ADD COLUMN captured_at TEXT NOT NULL DEFAULT '';
      ALTER TABLE payments ADD COLUMN capture_requested_at TEXT NOT NULL DEFAULT '';
    `);
    await db.exec("PRAGMA user_version = 11");
  }
  if (await userVersion(db) < 12) {
    await db.exec(`
      ALTER TABLE platform_settings ADD COLUMN ai_cap_cents INTEGER NOT NULL DEFAULT 500;
      ALTER TABLE platform_settings ADD COLUMN min_cover_cents INTEGER NOT NULL DEFAULT 500000000;
      CREATE TABLE ai_uses (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        helper TEXT NOT NULL,
        model TEXT NOT NULL,
        demo INTEGER NOT NULL,
        month TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cost_cents INTEGER NOT NULL,
        subject_type TEXT NOT NULL DEFAULT '',
        subject_id TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
    `);
    await db.exec("PRAGMA user_version = 12");
  }
  if (await userVersion(db) < 13) {
    await db.exec(`
      ALTER TABLE users ADD COLUMN suspended INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE users ADD COLUMN suspended_reason TEXT NOT NULL DEFAULT '';
      ALTER TABLE payments ADD COLUMN payout_paused INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE payments ADD COLUMN payout_pause_reason TEXT NOT NULL DEFAULT '';
      ALTER TABLE contractor_documents ADD COLUMN owner_check TEXT NOT NULL DEFAULT '';
      ALTER TABLE contractor_documents ADD COLUMN owner_note TEXT NOT NULL DEFAULT '';
      CREATE TABLE contractor_strikes (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    await db.exec("PRAGMA user_version = 13");
  }
  if (await userVersion(db) < 14) {
    await db.exec("ALTER TABLE platform_settings ADD COLUMN contractor_ai_cap_cents INTEGER NOT NULL DEFAULT 200");
    await db.exec("PRAGMA user_version = 14");
  }
  if (await userVersion(db) < 17) {
    await db.exec(`
      ALTER TABLE platform_settings ADD COLUMN assistant_name TEXT NOT NULL DEFAULT 'Chloe';
      ALTER TABLE platform_settings ADD COLUMN assistant_greeting TEXT NOT NULL DEFAULT 'Hi, I''m {name}, your AI assistant. How can I help you today?';
      ALTER TABLE platform_settings ADD COLUMN assistant_tone TEXT NOT NULL DEFAULT 'friendly';
      ALTER TABLE platform_settings ADD COLUMN web_search_enabled INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE buildings ADD COLUMN building_use TEXT NOT NULL DEFAULT '';
      ALTER TABLE buildings ADD COLUMN building_class TEXT NOT NULL DEFAULT '';
      CREATE TABLE ai_memory (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        organisation_id TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE ai_feedback (
        id TEXT PRIMARY KEY,
        organisation_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        vote TEXT NOT NULL,
        correction TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE TABLE regulation_sources (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        section TEXT NOT NULL,
        excerpt TEXT NOT NULL,
        classes TEXT NOT NULL,
        topics TEXT NOT NULL,
        last_checked TEXT NOT NULL,
        reviewed INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE building_duties (
        id TEXT PRIMARY KEY,
        building_id TEXT NOT NULL,
        organisation_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        due_on TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
    `);
    await db.exec("PRAGMA user_version = 17");
  }
  await ensureAdminSchema(db);
  if (await userVersion(db) < 18) await db.exec("PRAGMA user_version = 18");
  if (!await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'geo_cache'").get()) {
    await db.exec(`
      CREATE TABLE geo_cache (
        key TEXT PRIMARY KEY,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }
  if (await userVersion(db) < 19) await db.exec("PRAGMA user_version = 19");
  const settingColumns = (await db.prepare("PRAGMA table_info(platform_settings)").all()).map(column => column.name);
  if (!settingColumns.includes("design_theme")) {
    await db.exec("ALTER TABLE platform_settings ADD COLUMN design_theme TEXT NOT NULL DEFAULT 'taskspeck'");
  }
  if (await userVersion(db) < 20) await db.exec("PRAGMA user_version = 20");
  if (!await columnExists(db, "quotes", "decline_reason")) {
    await db.exec("ALTER TABLE quotes ADD COLUMN decline_reason TEXT NOT NULL DEFAULT ''");
    await db.exec("ALTER TABLE quotes ADD COLUMN declined_at TEXT NOT NULL DEFAULT ''");
  }
  if (!await columnExists(db, "contractor_strikes", "job_id")) {
    await db.exec("ALTER TABLE contractor_strikes ADD COLUMN job_id TEXT NOT NULL DEFAULT ''");
  }
  if (!await columnExists(db, "contractor_strikes", "kind")) {
    await db.exec("ALTER TABLE contractor_strikes ADD COLUMN kind TEXT NOT NULL DEFAULT 'note'");
  }
  if (await userVersion(db) < 21) await db.exec("PRAGMA user_version = 21");
  if (!await columnExists(db, "jobs", "arrival_status")) {
    await db.exec(`
      ALTER TABLE jobs ADD COLUMN arrival_status TEXT NOT NULL DEFAULT '';
      ALTER TABLE jobs ADD COLUMN arrival_eta INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE jobs ADD COLUMN arrival_at TEXT NOT NULL DEFAULT '';
      ALTER TABLE jobs ADD COLUMN arrival_distance_m INTEGER;
      ALTER TABLE jobs ADD COLUMN arrival_confirmed INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE jobs ADD COLUMN safety_answers TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE jobs ADD COLUMN stopped_unsafe INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE jobs ADD COLUMN review_reminded_at TEXT NOT NULL DEFAULT '';
      ALTER TABLE jobs ADD COLUMN challenges TEXT NOT NULL DEFAULT '[]';
      CREATE TABLE job_evidence (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        kind TEXT NOT NULL,
        distance_m INTEGER,
        stored_name TEXT NOT NULL,
        content_type TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }
  if (await userVersion(db) < 22) await db.exec("PRAGMA user_version = 22");
  if (!await columnExists(db, "jobs", "work_order")) {
    await db.exec("ALTER TABLE jobs ADD COLUMN work_order TEXT NOT NULL DEFAULT ''");
    await db.exec("ALTER TABLE quotes ADD COLUMN quote_number TEXT NOT NULL DEFAULT ''");
    await db.exec(`
      CREATE TABLE number_counters (
        name TEXT PRIMARY KEY,
        next_value INTEGER NOT NULL
      );
      CREATE TABLE job_variations (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        number TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'requested',
        decline_reason TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        decided_at TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE job_invoices (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        number TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        gst INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'received',
        return_reason TEXT NOT NULL DEFAULT '',
        stored_name TEXT NOT NULL DEFAULT '',
        original_name TEXT NOT NULL DEFAULT '',
        content_type TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
    `);
  }
  if (await userVersion(db) < 23) await db.exec("PRAGMA user_version = 23");
  if (!await columnExists(db, "platform_settings", "gst_on_fee")) {
    await db.exec("ALTER TABLE platform_settings ADD COLUMN gst_on_fee INTEGER NOT NULL DEFAULT 0");
    await db.exec("ALTER TABLE platform_settings ADD COLUMN overdue_pause_days INTEGER NOT NULL DEFAULT 7");
    await db.exec("ALTER TABLE platform_settings ADD COLUMN max_pay_days INTEGER NOT NULL DEFAULT 14");
    await db.exec("ALTER TABLE buildings ADD COLUMN payer TEXT NOT NULL DEFAULT 'accounts'");
    await db.exec("ALTER TABLE buildings ADD COLUMN payment_email TEXT NOT NULL DEFAULT ''");
    await db.exec("ALTER TABLE buildings ADD COLUMN payment_terms_days INTEGER NOT NULL DEFAULT 14");
    await db.exec("ALTER TABLE buildings ADD COLUMN payments_paused INTEGER NOT NULL DEFAULT 0");
    await db.exec("ALTER TABLE jobs ADD COLUMN closed_at TEXT NOT NULL DEFAULT ''");
    await db.exec("ALTER TABLE payments ADD COLUMN release_on TEXT NOT NULL DEFAULT ''");
    await db.exec("ALTER TABLE payments ADD COLUMN refunded_cents INTEGER NOT NULL DEFAULT 0");
    await db.exec("ALTER TABLE payments ADD COLUMN dispute_status TEXT NOT NULL DEFAULT ''");
    await db.exec(`
      CREATE TABLE payment_requests (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        number TEXT NOT NULL,
        kind TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        due_on TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft',
        payer_email TEXT NOT NULL DEFAULT '',
        sent_at TEXT NOT NULL DEFAULT '',
        paid_at TEXT NOT NULL DEFAULT '',
        payment_id TEXT NOT NULL DEFAULT '',
        reminders INTEGER NOT NULL DEFAULT 0,
        last_reminded_at TEXT NOT NULL DEFAULT '',
        failure_reason TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
    `);
  }
  if (await userVersion(db) < 24) await db.exec("PRAGMA user_version = 24");
  if (!await columnExists(db, "users", "notify_channels")) {
    await db.exec("ALTER TABLE users ADD COLUMN notify_channels TEXT NOT NULL DEFAULT '{\"email\":true,\"sms\":false,\"push\":true}'");
    await db.exec("ALTER TABLE users ADD COLUMN notify_events TEXT NOT NULL DEFAULT '{}'");
    await db.exec(`
      CREATE TABLE push_subscriptions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        endpoint TEXT NOT NULL DEFAULT '',
        p256dh TEXT NOT NULL DEFAULT '',
        auth_key TEXT NOT NULL DEFAULT '',
        demo INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
    `);
  }
  if (await userVersion(db) < 25) await db.exec("PRAGMA user_version = 25");
  if (await userVersion(db) < 26) {
    if (!await columnExists(db, "platform_settings", "reminder_every_days")) {
      await db.exec("ALTER TABLE platform_settings ADD COLUMN reminder_every_days INTEGER NOT NULL DEFAULT 7");
    }
    await db.exec("UPDATE buildings SET payments_paused = 0");
    await db.exec("PRAGMA user_version = 26");
  }
  if (await userVersion(db) < 27) {
    if (!await columnExists(db, "buildings", "committee_emails")) {
      await db.exec("ALTER TABLE buildings ADD COLUMN committee_emails TEXT NOT NULL DEFAULT ''");
      await db.exec("ALTER TABLE buildings ADD COLUMN owner_name TEXT NOT NULL DEFAULT ''");
      await db.exec("ALTER TABLE buildings ADD COLUMN owner_email TEXT NOT NULL DEFAULT ''");
      await db.exec("ALTER TABLE users ADD COLUMN report_schedule TEXT NOT NULL DEFAULT 'off'");
      await db.exec("ALTER TABLE users ADD COLUMN report_last_on TEXT NOT NULL DEFAULT ''");
      await db.exec(`
        CREATE TABLE submitted_reports (
          id TEXT PRIMARY KEY,
          building_id TEXT NOT NULL,
          organisation_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          period TEXT NOT NULL,
          html TEXT NOT NULL,
          sent_to TEXT NOT NULL,
          sent_by TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE invoice_chases (
          job_id TEXT PRIMARY KEY,
          last_at TEXT NOT NULL,
          count INTEGER NOT NULL DEFAULT 0
        );
      `);
    }
    await db.exec("PRAGMA user_version = 27");
  }
  if (await userVersion(db) < 28) {
    await db.exec(`
      CREATE TABLE login_attempts_v2 (
        email TEXT NOT NULL,
        ip TEXT NOT NULL DEFAULT '',
        failures INTEGER NOT NULL DEFAULT 0,
        locked_until TEXT,
        PRIMARY KEY (email, ip)
      );
      INSERT INTO login_attempts_v2 (email, ip, failures, locked_until)
        SELECT email, '', failures, locked_until FROM login_attempts;
      DROP TABLE login_attempts;
      ALTER TABLE login_attempts_v2 RENAME TO login_attempts;
    `);
    if (!await columnExists(db, "platform_settings", "maintenance_ran_on")) {
      await db.exec("ALTER TABLE platform_settings ADD COLUMN maintenance_ran_on TEXT NOT NULL DEFAULT ''");
    }
    await db.exec("PRAGMA user_version = 28");
  }
  if (await userVersion(db) < 29) {
    if (!await columnExists(db, "platform_settings", "deposit_arrival_hours")) {
      await db.exec("ALTER TABLE platform_settings ADD COLUMN deposit_arrival_hours INTEGER NOT NULL DEFAULT 24");
    }
    if (!await columnExists(db, "jobs", "arrival_release_due_at")) {
      await db.exec(`
        ALTER TABLE jobs ADD COLUMN arrival_release_due_at TEXT NOT NULL DEFAULT '';
        ALTER TABLE jobs ADD COLUMN arrival_dispute_at TEXT NOT NULL DEFAULT '';
        ALTER TABLE jobs ADD COLUMN arrival_dispute_reason TEXT NOT NULL DEFAULT '';
      `);
    }
    await db.exec("PRAGMA user_version = 29");
  }
  await applyVersionedMigrations(db);
}

async function tableExists(db, name) {
  return !!await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

async function columnExists(db, table, column) {
  return (await db.prepare(`PRAGMA table_info(${table})`).all()).some(row => row.name === column);
}

async function ensureAdminSchema(db) {
  if (!await columnExists(db, "platform_settings", "reminder_check_hours")) {
    await db.exec("ALTER TABLE platform_settings ADD COLUMN reminder_check_hours INTEGER NOT NULL DEFAULT 3");
  }
  if (await tableExists(db, "mail_log")) return;
  await db.exec(`
    CREATE TABLE mail_log (
      id TEXT PRIMARY KEY,
      to_email TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE TABLE admin_notes (
      id TEXT PRIMARY KEY,
      subject_type TEXT NOT NULL,
      subject_id TEXT NOT NULL,
      body TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE email_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE email_drafts (
      id TEXT PRIMARY KEY,
      to_user_id TEXT NOT NULL DEFAULT '',
      to_email TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      created_at TEXT NOT NULL,
      sent_at TEXT NOT NULL DEFAULT ''
    );
  `);
  const { resetPasswordSubject, resetPasswordText, verifyEmailSubject, verifyEmailText } = await import("./branding.js");
  const now = new Date().toISOString();
  const template = await db.prepare("INSERT INTO email_templates (id, name, subject, body, updated_at) VALUES (?, ?, ?, ?, ?)");
  template.run("verify", "Confirm email", verifyEmailSubject(), verifyEmailText("{{link}}"), now);
  template.run("reset", "Password reset", resetPasswordSubject(), resetPasswordText("{{link}}"), now);
  template.run("document-expiry", "Document expiry", "A document is close to expiry", "{{name}}'s {{kind}} {{when}}. The badge stays Documents checked (self-declared).", now);
  template.run("deposit-reminder", "Deposit reminder", "The deposit is still unpaid", "The deposit for \"{{title}}\" is still unpaid. Pay it before {{due}} or the approval will lapse. No fee has been charged.", now);
  template.run("deposit-lapsed", "Deposit lapsed", "The approval has lapsed", "The manager did not pay the deposit for \"{{title}}\" in time. You are free. No fee was charged and no money moved.", now);
}

export async function audit(db, event) {
  await db.prepare(`INSERT INTO audit_events (at, actor_id, organisation_id, action, subject_type, subject_id, detail)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    new Date().toISOString(),
    event.actorId || null,
    event.organisationId || null,
    event.action,
    event.subjectType || null,
    event.subjectId || null,
    JSON.stringify(event.detail || {})
  );
}
