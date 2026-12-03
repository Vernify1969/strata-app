import test from "node:test";
import assert from "node:assert/strict";
import { client, lastLink, startApp } from "./helpers.js";
import { deliverNotice, readPrefs } from "../src/notify.js";

const manager = {
  kind: "manager", role: "building_manager", name: "Alex Nguyen", email: "alex@harbour.example",
  mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
};

async function signIn(api, server, details) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  await api("GET", link.slice(link.indexOf("/api/")));
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
}

test("notices use email and in-app only, not text messages", async () => {
  const server = await startApp();
  const api = client(server.base);
  try {
    await signIn(api, server, manager);
    const prefs = await api("GET", "/api/me/notifications");
    assert.equal(prefs.json.channels.email, true);
    assert.equal(prefs.json.channels.push, true);
    assert.equal(prefs.json.channels.sms, undefined);
    const row = server.app.locals.db.prepare("UPDATE users SET notify_channels = ? WHERE email = ?").run(
      JSON.stringify({ email: true, sms: true, push: true }), manager.email
    );
    void row;
    const legacy = readPrefs(server.app.locals.db.prepare("SELECT notify_channels FROM users WHERE email = ?").get(manager.email));
    assert.equal(legacy.channels.sms, undefined);
    const sent = await deliverNotice(server.app.locals.db, server.config.mail, server.config, {
      userId: server.app.locals.db.prepare("SELECT id FROM users WHERE email = ?").get(manager.email).id,
      event: "msg",
      subject: "Test",
      text: "Hello"
    });
    assert.equal(sent.sms, undefined);
    const page = await (await fetch(server.base + "/")).text();
    assert.doesNotMatch(page, /notify\.ch\.sms/);
    assert.doesNotMatch(page, /Text message \(never used/);
    assert.match(page, /does not send text messages/i);
  } finally {
    await server.close();
  }
});

test("before approval, contractors on a job share one message board and do not see the street", async () => {
  const server = await startApp();
  const alex = client(server.base);
  const plumber = client(server.base);
  const spark = client(server.base);
  try {
    await signIn(alex, server, manager);
    await alex("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "bank", businessName: "Harbour OC" });
    const building = await alex("POST", "/api/buildings", {
      name: "Harbour View", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    await alex("PATCH", "/api/buildings/" + building.json.building.id, { tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3 });
    const job = await alex("POST", "/api/jobs", { buildingId: building.json.building.id, title: "Tap", area: "Kitchen", tradeId: "plumbing" });

    await signIn(plumber, server, {
      kind: "contractor", name: "Sam Plumber", businessName: "Sam Plumbing", email: "sam@plumbing.example",
      mobile: "0400222333", password: "Pipes123", confirm: "Pipes123", agree: true
    });
    await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });
    await signIn(spark, server, {
      kind: "contractor", name: "Pat Spark", businessName: "Pat Electrical", email: "pat@spark.example",
      mobile: "0400333444", password: "Sparks12", confirm: "Sparks12", agree: true
    });
    await spark("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });

    assert.equal((await spark("POST", "/api/jobs/" + job.json.job.id + "/messages", { text: "Can we see the stop tap?" })).status, 403);
    await plumber("POST", "/api/jobs/" + job.json.job.id + "/quotes", { price: 180, scope: ["Washer"], date: "2026-12-02", time: "09:00", depositType: "none" });
    await spark("POST", "/api/jobs/" + job.json.job.id + "/quotes", { price: 200, scope: ["Washer"], date: "2026-12-03", time: "09:00", depositType: "none" });

    const seen = await plumber("GET", "/api/jobs/" + job.json.job.id);
    assert.equal(seen.json.job.place.street, "");
    assert.equal(seen.json.job.phone, "");
    assert.equal(seen.json.job.messagesShared, true);

    assert.equal((await alex("POST", "/api/jobs/" + job.json.job.id + "/messages", { text: "The stop tap is under the sink." })).status, 201);
    const samView = await plumber("GET", "/api/jobs/" + job.json.job.id);
    const patView = await spark("GET", "/api/jobs/" + job.json.job.id);
    assert.equal(samView.json.job.messages.length, 1);
    assert.equal(patView.json.job.messages.length, 1);
    assert.match(samView.json.job.messages[0].text, /under the sink/);

    const quoteId = server.app.locals.db.prepare("SELECT id FROM quotes WHERE job_id = ? AND contractor_user_id = (SELECT id FROM users WHERE email = 'sam@plumbing.example')").get(job.json.job.id).id;
    await alex("PATCH", "/api/buildings/" + building.json.building.id, { tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3 });
    await alex("POST", "/api/jobs/" + job.json.job.id + "/approve", { quoteId });
    const booked = await plumber("GET", "/api/jobs/" + job.json.job.id);
    assert.equal(booked.json.job.messagesShared, false);
    assert.equal(booked.json.job.place.street, "Collins Street");
    assert.ok(booked.json.job.phone || booked.json.job.access !== undefined);
  } finally {
    await server.close();
  }
});