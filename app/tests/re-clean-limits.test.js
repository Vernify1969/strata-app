import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { client, dayOffset, lastLink, startApp, TINY_JPEG, MINIMAL_MP4 } from "./helpers.js";

async function signIn(api, server, details) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  await api("GET", link.slice(link.indexOf("/api/")));
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
}

async function onsiteToReview(plumber, alex, id, building) {
  await plumber("POST", "/api/jobs/" + id + "/arrival", { status: "arrived", lat: building.lat, lng: building.lng });
  await plumber("POST", "/api/jobs/" + id + "/safety", { answers: ["yes", "yes", "yes", "yes", "yes"] });
  await plumber("POST", "/api/jobs/" + id + "/start", {});
  for (let n = 0; n < 3; n += 1) {
    await plumber("POST", "/api/jobs/" + id + "/evidence", { stage: "before", kind: "photo", lat: building.lat, lng: building.lng, data: TINY_JPEG });
    await plumber("POST", "/api/jobs/" + id + "/evidence", { stage: "after", kind: "photo", lat: building.lat, lng: building.lng, data: TINY_JPEG });
  }
  await plumber("POST", "/api/jobs/" + id + "/evidence", { stage: "after", kind: "video", lat: building.lat, lng: building.lng, data: MINIMAL_MP4 });
  const submitted = await plumber("POST", "/api/jobs/" + id + "/submit-work", {});
  assert.equal(submitted.json.stage, "review0");
}

async function challengePhoto(manager, id) {
  const res = await manager("POST", "/api/jobs/" + id + "/challenge-evidence", { data: TINY_JPEG });
  assert.equal(res.status, 201);
}

async function fixEvidence(plumber, id, building, stage) {
  for (let n = 0; n < 2; n += 1) {
    await plumber("POST", "/api/jobs/" + id + "/evidence", { stage, kind: "photo", lat: building.lat, lng: building.lng, data: TINY_JPEG });
  }
  await plumber("POST", "/api/jobs/" + id + "/evidence", { stage, kind: "video", lat: building.lat, lng: building.lng, data: MINIMAL_MP4 });
}

test("a job allows one fix and one final fix, then releases payment", async () => {
  const server = await startApp({ securityGate: true });
  const alex = client(server.base);
  const plumber = client(server.base);
  try {
    await signIn(alex, server, {
      kind: "manager", role: "building_manager", name: "Alex Nguyen", email: "alex@reclean.example",
      mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
    });
    await alex("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "bank", businessName: "Harbour View OC" });
    const created = await alex("POST", "/api/buildings", {
      name: "Harbour View", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    const building = created.json.building;
    await alex("PATCH", "/api/buildings/" + building.id, { tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3 });
    const posted = await alex("POST", "/api/jobs", {
      buildingId: building.id, title: "Lobby tap", area: "Lobby", tradeId: "plumbing", deadline: dayOffset(30)
    });
    const id = posted.json.job.id;
    await signIn(plumber, server, {
      kind: "contractor", name: "Sam Okonkwo", businessName: "Sam Plumbing", email: "sam@reclean.example",
      mobile: "0400222333", password: "Pipes123", confirm: "Pipes123", agree: true
    });
    await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });
    const quote = await plumber("POST", "/api/jobs/" + id + "/quotes", {
      price: 180, scope: ["Replace the washer", "Test for leaks"], date: "2026-12-02", time: "09:00", depositType: "none"
    });
    assert.equal((await alex("POST", "/api/jobs/" + id + "/approve", { quoteId: quote.json.quoteId })).status, 200);
    await onsiteToReview(plumber, alex, id, building);

    assert.equal((await alex("POST", "/api/jobs/" + id + "/challenge", { items: ["Replace the washer"] })).status, 400);
    await challengePhoto(alex, id);
    const fix1 = await alex("POST", "/api/jobs/" + id + "/challenge", { items: ["Replace the washer"], note: "Still dripping" });
    assert.equal(fix1.json.stage, "fix1");
    assert.equal((await alex("POST", "/api/jobs/" + id + "/challenge", { items: ["Replace the washer"] })).status, 400);

    await fixEvidence(plumber, id, building, "fix1");
    assert.equal((await plumber("POST", "/api/jobs/" + id + "/submit-work", {})).json.stage, "review1");

    await challengePhoto(alex, id);
    const fix2 = await alex("POST", "/api/jobs/" + id + "/challenge", { items: ["Test for leaks"], note: "Leak remains" });
    assert.equal(fix2.json.stage, "fix2");
    const blocked = await alex("POST", "/api/jobs/" + id + "/challenge", { items: ["Test for leaks"] });
    assert.equal(blocked.status, 400);
    assert.match(blocked.json.error, /does not run further challenges/);

    const db = new DatabaseSync(server.config.databasePath);
    const orgId = db.prepare("SELECT organisation_id FROM jobs WHERE id = ?").get(id).organisation_id;
    db.prepare(`INSERT INTO payments (id, job_id, organisation_id, amount_cents, fee_cents, net_cents, status, idempotency_key, provider_ref, holder, created_at, kind, urgent_fee_cents, release_on)
      VALUES ('pay-reclean', ?, ?, 18000, 2700, 15300, 'succeeded', 'reclean-1', 'pi_reclean', 'stripe', '2026-12-02T00:00:00.000Z', 'full', 0, 'complete')`).run(id, orgId);

    await fixEvidence(plumber, id, building, "fix2");
    const done = await plumber("POST", "/api/jobs/" + id + "/submit-work", {});
    assert.equal(done.json.stage, "released");
    assert.equal(done.json.released, 1);
    assert.ok(db.prepare("SELECT released_at FROM payments WHERE id = 'pay-reclean'").get().released_at);
    assert.equal(db.prepare("SELECT stage FROM jobs WHERE id = ?").get(id).stage, "released");
    db.close();
  } finally {
    await server.close();
  }
});