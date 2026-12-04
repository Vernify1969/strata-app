import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../src/db.js";
import {
  SAFETY_SCHEMA_VERSION,
  applyVersionedMigrations,
  backupDatabase,
  integrityTriggersPresent,
  restoreDatabase,
  rollbackMigration,
  withTransaction
} from "../src/db-safety.js";
import { client, lastLink, startApp } from "./helpers.js";
import { newId } from "../src/ids.js";

test("migration 30 rolls back and reapplies, and bad money rows are refused", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strata-db-safety-"));
  const file = path.join(dir, "strata.db");
  const db = await openDatabase(file);
  try {
    assert.equal((await db.prepare("PRAGMA user_version").get()).user_version, SAFETY_SCHEMA_VERSION);
    assert.ok(await integrityTriggersPresent(db));
    assert.throws(() => {
      db.prepare(`INSERT INTO payments (id, job_id, organisation_id, amount_cents, fee_cents, net_cents, status, idempotency_key, provider_ref, holder, created_at, kind)
        VALUES (?, ?, ?, ?, ?, ?, 'failed', ?, '', 'stripe', ?, 'full')`).run(
        newId(), "job-x", "org-x", 100, 10, 80, newId(), new Date().toISOString()
      );
    }, /amount must equal fee plus net/);

    await rollbackMigration(db, SAFETY_SCHEMA_VERSION);
    assert.equal((await db.prepare("PRAGMA user_version").get()).user_version, SAFETY_SCHEMA_VERSION - 1);
    if (SAFETY_SCHEMA_VERSION >= 42) {
      await rollbackMigration(db, 41);
      assert.equal((await db.prepare("PRAGMA user_version").get()).user_version, 40);
    }
    if (SAFETY_SCHEMA_VERSION >= 41) {
      await rollbackMigration(db, 40);
      assert.equal((await db.prepare("PRAGMA user_version").get()).user_version, 39);
    }
    if (SAFETY_SCHEMA_VERSION >= 40) {
      await rollbackMigration(db, 39);
      assert.equal((await db.prepare("PRAGMA user_version").get()).user_version, 38);
    }
    if (SAFETY_SCHEMA_VERSION >= 39) {
      await rollbackMigration(db, 38);
      assert.equal((await db.prepare("PRAGMA user_version").get()).user_version, 37);
    }
    if (SAFETY_SCHEMA_VERSION >= 38) {
      await rollbackMigration(db, 37);
      assert.equal((await db.prepare("PRAGMA user_version").get()).user_version, 36);
    }
    if (SAFETY_SCHEMA_VERSION >= 37) {
      await rollbackMigration(db, 36);
      assert.equal((await db.prepare("PRAGMA user_version").get()).user_version, 35);
    }
    await rollbackMigration(db, 35);
    assert.equal((await db.prepare("PRAGMA user_version").get()).user_version, 34);
    await rollbackMigration(db, 34);
    assert.equal((await db.prepare("PRAGMA user_version").get()).user_version, 33);
    await rollbackMigration(db, 33);
    assert.equal((await db.prepare("PRAGMA user_version").get()).user_version, 32);
    await rollbackMigration(db, 32);
    assert.equal((await db.prepare("PRAGMA user_version").get()).user_version, 31);
    await rollbackMigration(db, 31);
    assert.equal((await db.prepare("PRAGMA user_version").get()).user_version, 30);
    await rollbackMigration(db, 30);
    assert.equal((await db.prepare("PRAGMA user_version").get()).user_version, 29);
    assert.equal(await integrityTriggersPresent(db), false);

    await applyVersionedMigrations(db);
    assert.equal((await db.prepare("PRAGMA user_version").get()).user_version, SAFETY_SCHEMA_VERSION);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a backup can be restored and still holds the saved data", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strata-backup-"));
  const live = path.join(dir, "live.db");
  const backup = path.join(dir, "backup.db");
  const restored = path.join(dir, "restored.db");
  const db = await openDatabase(live);
  const marker = newId();
  try {
    const now = new Date().toISOString();
    await db.prepare("INSERT INTO organisations (id, name, world, created_at) VALUES (?, ?, 'common', ?)").run(marker, "Backup Marker Org", now);
    await backupDatabase(db, backup);
    assert.ok(fs.existsSync(backup));
    await db.prepare("DELETE FROM organisations WHERE id = ?").run(marker);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM organisations WHERE id = ?").get(marker)).n, 0);

    restoreDatabase(backup, restored);
    const copy = new DatabaseSync(restored, { readOnly: true });
    const row = copy.prepare("SELECT name FROM organisations WHERE id = ?").get(marker);
    copy.close();
    assert.equal(row.name, "Backup Marker Org");
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("quote approval stays all-or-nothing inside a transaction", async () => {
  const server = await startApp({ securityGate: true });
  const alex = client(server.base);
  const plumber = client(server.base);
  try {
    const register = {
      kind: "manager", role: "building_manager", name: "Alex Nguyen", email: "alex@harbour.example",
      mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
    };
    assert.equal((await alex("POST", "/api/register", register)).status, 201);
    const link = lastLink(server.config.outboxPath).link;
    await alex("GET", link.slice(link.indexOf("/api/")));
    assert.equal((await alex("POST", "/api/login", { email: register.email, password: register.password })).status, 200);
    await alex("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "bank", businessName: "Harbour OC" });
    const building = await alex("POST", "/api/buildings", {
      name: "Harbour View", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    await alex("PATCH", "/api/buildings/" + building.json.building.id, { tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3 });
    const job = await alex("POST", "/api/jobs", { buildingId: building.json.building.id, title: "Tap", area: "Kitchen", tradeId: "plumbing" });
    await alex("POST", "/api/register", {
      kind: "contractor", name: "Sam Okonkwo", businessName: "Sam Plumbing", email: "sam@plumbing.example",
      mobile: "0400222333", password: "Pipes123", confirm: "Pipes123", agree: true
    });
    const plumberLink = lastLink(server.config.outboxPath).link;
    await plumber("GET", plumberLink.slice(plumberLink.indexOf("/api/")));
    await plumber("POST", "/api/login", { email: "sam@plumbing.example", password: "Pipes123" });
    await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });
    const quote = await plumber("POST", "/api/jobs/" + job.json.job.id + "/quotes", {
      price: 180, scope: ["Washer"], date: "2026-12-02", time: "09:00", depositType: "none"
    });
    const approved = await alex("POST", "/api/jobs/" + job.json.job.id + "/approve", { quoteId: quote.json.quoteId });
    assert.equal(approved.status, 200);
    const stored = await alex("GET", "/api/jobs/" + job.json.job.id);
    assert.equal(stored.json.job.stage, "approved");
    assert.ok(stored.json.job.awardedQuoteId);

    const db = server.app.locals.db;
    let rolled = false;
    try {
      await withTransaction(db, async () => {
        await db.prepare("UPDATE jobs SET stage = 'approved', awarded_quote_id = NULL, contractor_user_id = NULL WHERE id = ?").run(job.json.job.id);
        rolled = true;
      });
    } catch {
      rolled = false;
    }
    assert.equal(rolled, false);
  } finally {
    await server.close();
  }
});