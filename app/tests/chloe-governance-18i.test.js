import test from "node:test";
import assert from "node:assert/strict";
import { citedAnswer as cited } from "../src/regulations.js";
import {
  DEFAULT_PLATFORM_AI_CAP_CENTS,
  platformAiStatus as govStatus,
  processPlatformSpendAlerts as govAlerts,
  runRegressionSuite as govRegression,
  assertChloeAllowed as govAssert
} from "../src/chloe-governance.js";
import { client, lastLink, startApp } from "./helpers.js";
import { newId } from "../src/ids.js";
import { SAFETY_SCHEMA_VERSION } from "../src/db-safety.js";

test("migration 42 is applied and platform cap defaults to A$100", async () => {
  const server = await startApp();
  try {
    assert.equal(server.app.locals.db.prepare("PRAGMA user_version").get().user_version, SAFETY_SCHEMA_VERSION);
    const row = server.app.locals.db.prepare("SELECT platform_ai_cap_cents FROM platform_settings WHERE id = 'main'").get();
    assert.equal(row.platform_ai_cap_cents, DEFAULT_PLATFORM_AI_CAP_CENTS);
  } finally {
    await server.close();
  }
});

test("regulation answers show Victoria, source link, and not legal advice", () => {
  const answer = cited([
    { title: "Building Act 1993 (Vic)", url: "https://www.legislation.vic.gov.au/in-force/acts/building-act-1993", section: "Act", excerpt: "Pointer.", lastChecked: "2026-11-18" }
  ]);
  assert.match(answer.text, /Victoria, Australia/);
  assert.match(answer.text, /legislation\.vic\.gov\.au/);
  assert.match(answer.text, /General information only, not legal advice/);
  assert.equal(answer.sourced, true);
});

test("platform spend alerts fire once per threshold and Chloe pauses at cap", async () => {
  const server = await startApp({
    anthropicApiKey: "",
    owner: { email: "owner@taskspeck.example", password: "HarbourOwner9", name: "Nick Owner" }
  });
  const db = server.app.locals.db;
  const month = new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit" }).format(new Date());
  try {
    const settings = { platformAiCapCents: 1000, orgAiFairUseEnabled: false };
    const user = db.prepare("SELECT id FROM users LIMIT 1").get();
    assert.ok(user);
    await db.prepare(`INSERT INTO ai_uses (id, user_id, helper, model, demo, month, input_tokens, output_tokens, cost_cents, created_at)
      VALUES (?, ?, 'chloe', '', 0, ?, 0, 0, 600, ?)`).run(newId(), user.id, month, new Date().toISOString());
    const mail = { send: async () => ({ sent: true }) };
    await govAlerts(db, mail, server.config, settings);
    await govAlerts(db, mail, server.config, settings);
    const fifty = db.prepare("SELECT COUNT(*) AS n FROM ai_platform_spend_alerts WHERE month = ? AND threshold = 50").get(month).n;
    assert.equal(fifty, 1);
    await db.prepare(`INSERT INTO ai_uses (id, user_id, helper, model, demo, month, input_tokens, output_tokens, cost_cents, created_at)
      VALUES (?, ?, 'paperwork', '', 0, ?, 0, 0, 500, ?)`).run(newId(), user.id, month, new Date().toISOString());
    const status = await govStatus(db, settings);
    assert.equal(status.paused, true);
    const gate = await govAssert(db, settings, { id: "u1", role: "building_manager", organisation_id: "org1" });
    assert.equal(gate.status, 403);
    const reg = await govRegression(db);
    assert.equal(reg.passed, true);
  } finally {
    await server.close();
  }
});

test("not helpful feedback with correction creates a pending knowledge item", async () => {
  const server = await startApp({
    owner: { email: "owner@taskspeck.example", password: "HarbourOwner9", name: "Nick Owner" }
  });
  const mina = client(server.base);
  try {
    assert.equal((await mina("POST", "/api/register", {
      kind: "manager", role: "building_manager", name: "Mina Costa", email: "mina-gov@harbour.example",
      mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
    })).status, 201);
    const { link } = lastLink(server.config.outboxPath);
    await mina("GET", link.slice(link.indexOf("/api/")));
    assert.equal((await mina("POST", "/api/login", { email: "mina-gov@harbour.example", password: "Harbour1" })).status, 200);
    const res = await mina("POST", "/api/ai/feedback", {
      vote: "down",
      correction: "The answer should mention Consumer Affairs Victoria, not invent a fine.",
      messageExcerpt: "Who manages owners corporations?"
    });
    assert.equal(res.status, 201);
    const pending = server.app.locals.db.prepare("SELECT status FROM ai_knowledge_entries WHERE status = 'pending'").get();
    assert.equal(pending.status, "pending");
  } finally {
    await server.close();
  }
});