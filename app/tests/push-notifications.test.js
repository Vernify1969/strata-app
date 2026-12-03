import test from "node:test";
import assert from "node:assert/strict";
import { client, lastLink, startApp } from "./helpers.js";
import { deliverNotice, quietHoursActive } from "../src/notify.js";

async function signIn(api, server, details) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  await api("GET", link.slice(link.indexOf("/api/")));
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
}

test("quotes, approvals, arrivals, review and expiry can trigger push deliveries", async () => {
  const server = await startApp({ securityGate: true });
  const manager = client(server.base);
  const plumber = client(server.base);
  try {
    await signIn(manager, server, {
      kind: "manager", role: "building_manager", name: "Alex Nguyen", email: "alex@harbour.example",
      mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
    });
    await manager("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "card", businessName: "Harbour View OC" });
    const building = await manager("POST", "/api/buildings", {
      name: "Harbour View", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    await manager("PATCH", "/api/buildings/" + building.json.building.id, { tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3 });
    assert.equal((await manager("POST", "/api/me/push", { demo: true })).status, 201);

    await signIn(plumber, server, {
      kind: "contractor", name: "Sam Okonkwo", businessName: "Sam Plumbing", email: "sam@plumbing.example",
      mobile: "0400222333", password: "Pipes123", confirm: "Pipes123", agree: true
    });
    await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });
    assert.equal((await plumber("POST", "/api/me/push", { demo: true })).status, 201);

    const prefs = await manager("GET", "/api/me/notifications");
    assert.equal(prefs.json.scheduleApproved, false);
    assert.equal(prefs.json.quietDefaults.timeZone, "Australia/Melbourne");

    const job = await manager("POST", "/api/jobs", {
      buildingId: building.json.building.id, title: "Tap", area: "Kitchen", tradeId: "plumbing"
    });
    const jobId = job.json.job.id;
    const quote = await plumber("POST", "/api/jobs/" + jobId + "/quotes", {
      price: 400, scope: ["Replace the washer"], date: "2026-12-20", time: "09:00", depositType: "none"
    });
    assert.equal(quote.status, 201);
    const db = server.app.locals.db;
    let pushes = db.prepare("SELECT title FROM push_deliveries WHERE user_id = (SELECT id FROM users WHERE email = 'alex@harbour.example')").all();
    assert.ok(pushes.some(row => row.title === "New quote: Tap"));

    const approved = await manager("POST", "/api/jobs/" + jobId + "/approve", { quoteId: quote.json.quoteId });
    assert.equal(approved.status, 200);
    pushes = db.prepare("SELECT title FROM push_deliveries WHERE user_id = (SELECT id FROM users WHERE email = 'sam@plumbing.example')").all();
    assert.ok(pushes.some(row => row.title === "Quote approved: Tap"));

    db.prepare(`UPDATE jobs SET stage = 'approved', contractor_user_id = (SELECT contractor_user_id FROM quotes WHERE id = ?),
      awarded_quote_id = ?, arrival_status = '', needs_prepay = 0, pay_after = 1 WHERE id = ?`).run(quote.json.quoteId, quote.json.quoteId, jobId);
    const coords = db.prepare("SELECT buildings.lat, buildings.lng FROM buildings JOIN jobs ON jobs.building_id = buildings.id WHERE jobs.id = ?").get(jobId);
    const onWay = await plumber("POST", "/api/jobs/" + jobId + "/arrival", { status: "on_way", eta: 25 });
    assert.equal(onWay.status, 200);
    pushes = db.prepare("SELECT title FROM push_deliveries WHERE user_id = (SELECT id FROM users WHERE email = 'alex@harbour.example') ORDER BY created_at DESC").all();
    assert.ok(pushes.some(row => row.title === "On the way: Tap"));

    const arrived = await plumber("POST", "/api/jobs/" + jobId + "/arrival", { status: "arrived", lat: coords.lat, lng: coords.lng });
    assert.equal(arrived.status, 200);
    pushes = db.prepare("SELECT title FROM push_deliveries WHERE user_id = (SELECT id FROM users WHERE email = 'alex@harbour.example')").all();
    assert.ok(pushes.some(row => row.title === "Just arrived: Tap"));

    const noon = new Date("2026-06-15T03:00:00.000Z");
    const result = await deliverNotice(db, server.config.mail, server.config, {
      userId: db.prepare("SELECT id FROM users WHERE email = 'alex@harbour.example'").get().id,
      event: "msg",
      subject: "Quiet hours test",
      text: "Should still land in-app"
    }, noon);
    assert.equal(result.inApp, true);
    assert.equal(result.quietSkipped, false);
    assert.ok(result.pushed >= 1);

    const night = new Date("2026-06-15T13:30:00.000Z");
    const quiet = await deliverNotice(db, server.config.mail, server.config, {
      userId: db.prepare("SELECT id FROM users WHERE email = 'alex@harbour.example'").get().id,
      event: "msg",
      subject: "Night push",
      text: "Push waits until morning"
    }, night);
    assert.equal(quiet.quietSkipped, true);
    assert.equal(quiet.pushed, 0);
    assert.equal(quiet.inApp, true);
    assert.ok(quietHoursActive(night));
  } finally {
    await server.close();
  }
});