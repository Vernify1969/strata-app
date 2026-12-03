import test from "node:test";
import assert from "node:assert/strict";
import { client, lastLink, startApp } from "./helpers.js";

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

test("before approval each contractor has a private thread and cannot see rivals", async () => {
  const server = await startApp();
  const alex = client(server.base);
  const sam = client(server.base);
  const pat = client(server.base);
  try {
    await signIn(alex, server, manager);
    await alex("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "bank", businessName: "Harbour OC" });
    const building = await alex("POST", "/api/buildings", {
      name: "Harbour View", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    await alex("PATCH", "/api/buildings/" + building.json.building.id, { tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3 });
    const job = await alex("POST", "/api/jobs", { buildingId: building.json.building.id, title: "Tap", area: "Kitchen", tradeId: "plumbing" });
    const jobId = job.json.job.id;

    await signIn(sam, server, {
      kind: "contractor", name: "Sam Plumber", businessName: "Sam Plumbing", email: "sam@plumbing.example",
      mobile: "0400222333", password: "Pipes123", confirm: "Pipes123", agree: true
    });
    await sam("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });
    await signIn(pat, server, {
      kind: "contractor", name: "Pat Spark", businessName: "Pat Electrical", email: "pat@spark.example",
      mobile: "0400333444", password: "Sparks12", confirm: "Sparks12", agree: true
    });
    await pat("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });

    await sam("POST", "/api/jobs/" + jobId + "/quotes", { price: 180, scope: ["Washer"], date: "2026-12-02", time: "09:00", depositType: "none" });
    await pat("POST", "/api/jobs/" + jobId + "/quotes", { price: 200, scope: ["Washer"], date: "2026-12-03", time: "09:00", depositType: "none" });

    const db = server.app.locals.db;
    const samId = db.prepare("SELECT id FROM users WHERE email = 'sam@plumbing.example'").get().id;
    const patId = db.prepare("SELECT id FROM users WHERE email = 'pat@spark.example'").get().id;

    assert.equal((await sam("POST", "/api/jobs/" + jobId + "/messages", { text: "Sam-only question" })).status, 201);
    assert.equal((await pat("POST", "/api/jobs/" + jobId + "/messages", { text: "Pat-only question" })).status, 201);
    assert.equal((await alex("POST", "/api/jobs/" + jobId + "/messages", { text: "Reply to Sam", contractorId: samId })).status, 201);
    assert.equal((await alex("POST", "/api/jobs/" + jobId + "/messages", { text: "Reply to Pat", contractorId: patId })).status, 201);

    db.prepare(`INSERT INTO job_messages (id, job_id, contractor_user_id, author_user_id, body, created_at)
      VALUES ('legacy-msg', ?, '', ?, 'Old shared-board message', '2020-01-01T00:00:00.000Z')`).run(jobId, samId);

    const samView = await sam("GET", "/api/jobs/" + jobId);
    const patView = await pat("GET", "/api/jobs/" + jobId);
    const alexView = await alex("GET", "/api/jobs/" + jobId);

    assert.equal(samView.json.job.messagesShared, false);
    assert.equal(samView.json.job.messages.length, 2);
    assert.ok(samView.json.job.messages.every(row => row.contractorId === samId));
    assert.ok(samView.json.job.messages.some(row => /Sam-only/.test(row.text)));
    assert.ok(!samView.json.job.messages.some(row => /Pat-only/.test(row.text)));

    assert.equal(patView.json.job.messages.length, 2);
    assert.ok(patView.json.job.messages.every(row => row.contractorId === patId));
    assert.ok(!patView.json.job.messages.some(row => /Sam-only/.test(row.text)));

    assert.ok(alexView.json.job.messages.length >= 5);
    assert.ok(alexView.json.job.messages.some(row => row.text === "Old shared-board message"));

    assert.equal(samView.json.quotes.length, 1);
    assert.equal(samView.json.quotes[0].price, 180);
    assert.equal(patView.json.quotes.length, 1);
    assert.equal(patView.json.quotes[0].price, 200);
    assert.ok(alexView.json.quotes.length >= 2);

    const listSam = await sam("GET", "/api/jobs");
    assert.ok(listSam.json.contractors.every(person => person.id === samId));
    assert.ok(!JSON.stringify(listSam.json).includes("Pat Spark"));

    const samTimeline = samView.json.job.timeline.map(event => event.text || event.x).join(" ");
    const patTimeline = patView.json.job.timeline.map(event => event.text || event.x).join(" ");
    assert.match(samTimeline, /Offer sent for \$180/);
    assert.doesNotMatch(samTimeline, /Pat Spark|\$200/);
    assert.match(patTimeline, /Offer sent for \$200/);
    assert.doesNotMatch(patTimeline, /Sam Plumber|\$180/);

    const samNotes = db.prepare("SELECT body FROM notifications WHERE user_id = ? ORDER BY created_at").all(samId).map(row => row.body).join("\n");
    const patNotes = db.prepare("SELECT body FROM notifications WHERE user_id = ? ORDER BY created_at").all(patId).map(row => row.body).join("\n");
    assert.doesNotMatch(samNotes, /Pat-only|Pat Spark|\$200/);
    assert.doesNotMatch(patNotes, /Sam-only|Sam Plumber|\$180/);
    assert.match(samNotes, /Reply to Sam/);
    assert.match(patNotes, /Reply to Pat/);
  } finally {
    await server.close();
  }
});