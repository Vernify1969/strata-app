import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { client, lastLink, startApp } from "./helpers.js";

function manager(extra = {}) {
  return {
    kind: "manager",
    role: "building_manager",
    name: "Alex Nguyen",
    email: "alex@harbour.example",
    mobile: "0418220184",
    password: "Harbour1",
    confirm: "Harbour1",
    agree: true,
    ...extra
  };
}

async function signIn(api, server, details = manager()) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  assert.equal((await api("GET", link.slice(link.indexOf("/api/")))).status, 302);
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
}

test("the 72-hour review timer survives a server restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strata-timers-"));
  const shared = {
    root: dir,
    databasePath: path.join(dir, "strata.db"),
    outboxPath: path.join(dir, "outbox.jsonl"),
    timerTickMs: 250
  };

  let jobId = "";
  const server1 = await startApp(shared);
  const api = client(server1.base);
  try {
    await signIn(api, server1);
    await api("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "card", businessName: "Harbour View OC" });
    const building = await api("POST", "/api/buildings", {
      name: "Harbour View", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    assert.equal((await api("PATCH", "/api/buildings/" + building.json.building.id, {
      tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3
    })).status, 200);
    const job = await api("POST", "/api/jobs", {
      buildingId: building.json.building.id, title: "Tap", area: "Kitchen", tradeId: "plumbing"
    });
    jobId = job.json.job.id;
    const stillOpen = new Date(Date.now() + 2 * 3600_000).toISOString();
    const createdBy = server1.app.locals.db.prepare("SELECT created_by FROM jobs WHERE id = ?").get(jobId).created_by;
    server1.app.locals.db.prepare(`UPDATE jobs SET stage = 'review0', review_ends_at = ?, awarded_quote_id = 'q-timer-test',
      contractor_user_id = ?, approved_cents = 10000 WHERE id = ?`).run(stillOpen, createdBy, jobId);
    const list = await api("GET", "/api/jobs");
    const row = list.json.jobs.find(item => item.id === jobId);
    assert.equal(row.reviewEndsAt, stillOpen);
    assert.equal(new DatabaseSync(shared.databasePath, { readOnly: true }).prepare("SELECT stage FROM jobs WHERE id = ?").get(jobId).stage, "review0");
  } finally {
    await server1.close();
  }

  const expired = new Date(Date.now() - 60_000).toISOString();
  const db = new DatabaseSync(shared.databasePath);
  db.prepare("UPDATE jobs SET review_ends_at = ? WHERE id = ?").run(expired, jobId);
  db.close();

  const server2 = await startApp(shared);
  try {
    await new Promise(resolve => setTimeout(resolve, 700));
    const stage = new DatabaseSync(shared.databasePath, { readOnly: true }).prepare("SELECT stage FROM jobs WHERE id = ?").get(jobId).stage;
    assert.equal(stage, "released");
  } finally {
    await server2.close();
  }
});

test("runDueTimers on the cron endpoint processes due deadlines", async () => {
  const server = await startApp({ cronSecret: "cron-durable", serverTimers: false });
  const api = client(server.base);
  try {
    await signIn(api, server);
    await api("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "card", businessName: "Harbour View OC" });
    const building = await api("POST", "/api/buildings", {
      name: "Harbour View", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    await api("PATCH", "/api/buildings/" + building.json.building.id, {
      tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3
    });
    const job = await api("POST", "/api/jobs", {
      buildingId: building.json.building.id, title: "Light", area: "Lobby", tradeId: "electrical"
    });
    const jobId = job.json.job.id;
    const past = new Date(Date.now() - 1000).toISOString();
    const createdBy = server.app.locals.db.prepare("SELECT created_by FROM jobs WHERE id = ?").get(jobId).created_by;
    server.app.locals.db.prepare(`UPDATE jobs SET stage = 'review1', review_ends_at = ?, awarded_quote_id = 'q-timer-test',
      contractor_user_id = ?, approved_cents = 10000 WHERE id = ?`).run(past, createdBy, jobId);
    const ran = await fetch(server.base + "/api/cron/run", {
      method: "POST",
      headers: { authorization: "Bearer cron-durable" }
    });
    assert.equal(ran.status, 200);
    const body = await ran.json();
    assert.ok(body.due);
    assert.equal(body.due.released, 1);
    assert.equal(server.app.locals.db.prepare("SELECT stage FROM jobs WHERE id = ?").get(jobId).stage, "released");
  } finally {
    await server.close();
  }
});