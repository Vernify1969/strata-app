import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { client, lastLink, startApp } from "./helpers.js";
import {
  deliverNotice,
  flushQueuedPushes,
  genericPushText,
  nextQuietPushAt,
  quietHoursActive
} from "../src/notify.js";

async function signIn(api, server, details) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  await api("GET", link.slice(link.indexOf("/api/")));
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
}

test("push copy is short and hides names, prices and job titles", () => {
  const quote = genericPushText({ event: "quote", subject: "New quote: Kitchen tap" });
  assert.equal(quote.title, "New quote received");
  assert.equal(quote.body, "New quote received");
  assert.doesNotMatch(quote.title + quote.body, /tap|kitchen|\$/i);

  const msg = genericPushText({ event: "msg", subject: "New message on Boiler" });
  assert.equal(msg.title, "Message received");

  const review = genericPushText({ event: "review", subject: "Fix requested: Roof" });
  assert.equal(review.title, "Challenge received");

  const ends = genericPushText({ event: "review", subject: "24 hours left to review the work" });
  assert.equal(ends.title, "Review ends soon");
});

test("quotes, approvals, arrivals, review and expiry use generic push deliveries", async () => {
  // Quote and arrival pushes are immediate only outside quiet hours; pin Melbourne daytime so CI and evening runs match.
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-06-15T03:00:00.000Z") });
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
    const managerId = db.prepare("SELECT id FROM users WHERE email = 'alex@harbour.example'").get().id;
  let pushes = db.prepare("SELECT title, body FROM push_deliveries WHERE user_id = ?").all(managerId);
    assert.ok(pushes.some(row => row.title === "New quote received"));
    assert.ok(pushes.every(row => !/tap|sam|\$|400/i.test(row.title + row.body)));

    const inApp = db.prepare("SELECT body FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 1").get(managerId);
    assert.match(inApp.body, /Sam Okonkwo quoted \$400/i);

    const approved = await manager("POST", "/api/jobs/" + jobId + "/approve", { quoteId: quote.json.quoteId });
    assert.equal(approved.status, 200);
    const plumberId = db.prepare("SELECT id FROM users WHERE email = 'sam@plumbing.example'").get().id;
    pushes = db.prepare("SELECT title FROM push_deliveries WHERE user_id = ?").all(plumberId);
    assert.ok(pushes.some(row => row.title === "Quote approved"));

    db.prepare(`UPDATE jobs SET stage = 'approved', contractor_user_id = (SELECT contractor_user_id FROM quotes WHERE id = ?),
      awarded_quote_id = ?, arrival_status = '', needs_prepay = 0, pay_after = 1 WHERE id = ?`).run(quote.json.quoteId, quote.json.quoteId, jobId);
    const coords = db.prepare("SELECT buildings.lat, buildings.lng FROM buildings JOIN jobs ON jobs.building_id = buildings.id WHERE jobs.id = ?").get(jobId);
    const onWay = await plumber("POST", "/api/jobs/" + jobId + "/arrival", { status: "on_way", eta: 25 });
    assert.equal(onWay.status, 200);
    pushes = db.prepare("SELECT title FROM push_deliveries WHERE user_id = ? ORDER BY created_at DESC").all(managerId);
    assert.ok(pushes.some(row => row.title === "Contractor is on the way"));

    const arrived = await plumber("POST", "/api/jobs/" + jobId + "/arrival", { status: "arrived", lat: coords.lat, lng: coords.lng });
    assert.equal(arrived.status, 200);
    pushes = db.prepare("SELECT title FROM push_deliveries WHERE user_id = ?").all(managerId);
    assert.ok(pushes.some(row => row.title === "Contractor has arrived"));

    const noon = new Date("2026-06-15T03:00:00.000Z");
    const result = await deliverNotice(db, server.config.mail, server.config, {
      userId: managerId,
      event: "msg",
      subject: "Quiet hours test",
      text: "Sam wrote on \"Tap\": Hello with details"
    }, noon);
    assert.equal(result.inApp, true);
    assert.equal(result.quietSkipped, false);
    assert.ok(result.pushed >= 1);
    const daytimePush = db.prepare("SELECT title, body FROM push_deliveries WHERE title = ? ORDER BY created_at DESC LIMIT 1").get("Message received");
    assert.ok(daytimePush, "Message received push delivery");
    assert.equal(daytimePush.title, "Message received");
    assert.doesNotMatch(daytimePush.body, /tap|sam|hello/i);

    const night = new Date("2026-06-15T13:30:00.000Z");
    assert.ok(quietHoursActive(night));
    const quiet = await deliverNotice(db, server.config.mail, server.config, {
      userId: managerId,
      event: "msg",
      subject: "Night push",
      text: "Full in-app text stays visible in Notices"
    }, night);
    assert.equal(quiet.quietSkipped, true);
    assert.equal(quiet.pushed, 0);
    assert.equal(quiet.pushQueued, 1);
    assert.equal(quiet.inApp, true);
    const notice = db.prepare("SELECT body FROM notifications WHERE user_id = ? AND body = ?").get(
      managerId, "Full in-app text stays visible in Notices"
    );
    assert.ok(notice);

    const queued = db.prepare("SELECT title, body, deliver_at FROM queued_pushes WHERE user_id = ? AND sent_at = ''").all(managerId);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].title, "Message received");
    assert.equal(queued[0].deliver_at, nextQuietPushAt(night));

    const morning = new Date(queued[0].deliver_at);
    const flushed = await flushQueuedPushes(db, server.config, morning);
    assert.ok(flushed.sent >= 1);
    const afterMorning = db.prepare(
      "SELECT title FROM push_deliveries WHERE user_id = ? AND title = ? ORDER BY created_at DESC LIMIT 1"
    ).get(managerId, "Message received");
    assert.ok(afterMorning, "flushed quiet-hours push should appear in push_deliveries");
    assert.equal(afterMorning.title, "Message received");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM queued_pushes WHERE sent_at = ''").get().n, 0);
  } finally {
    await server.close();
    mock.timers.reset();
  }
});