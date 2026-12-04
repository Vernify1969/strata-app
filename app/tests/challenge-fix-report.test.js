import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { client, dayOffset, lastLink, startApp, TINY_JPEG, MINIMAL_MP4 } from "./helpers.js";
import { fixRequestReportLines } from "../src/report-tax.js";

async function signIn(api, server, details) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  await api("GET", link.slice(link.indexOf("/api/")));
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
}

test("the property job report lists fix requests, 72-hour review, and manager challenge photos", async () => {
  const server = await startApp();
  const pat = client(server.base);
  const plumber = client(server.base);
  try {
    await signIn(pat, server, {
      kind: "manager", role: "property_manager", name: "Pat Ellis", email: "pat-challenge@rentals.example",
      mobile: "0418333444", password: "Harbour1", confirm: "Harbour1", agree: true
    });
    await pat("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "bank", businessName: "Pat Lettings" });
    const shop = await pat("POST", "/api/buildings", {
      name: "Chapel Shop", streetNumber: "12", street: "Chapel Street", suburb: "Prahran", postcode: "3181"
    });
    const shopId = shop.json.building.id;
    await pat("PATCH", "/api/buildings/" + shopId, { ownerName: "Ada Owner", ownerEmail: "ada@owner.example" });
    const job = await pat("POST", "/api/jobs", { buildingId: shopId, title: "Shop tap", area: "Kitchen", tradeId: "plumbing", deadline: dayOffset(20) });
    const id = job.json.job.id;
    await signIn(plumber, server, {
      kind: "contractor", name: "Sam Okonkwo", businessName: "Sam Plumbing", email: "sam-challenge@plumbing.example",
      mobile: "0400222333", password: "Pipes123", confirm: "Pipes123", agree: true
    });
    await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3181" });
    await pat("PATCH", "/api/buildings/" + shopId + "/owner-standing-limit", { ownerStandingLimit: 500 });
    const quote = await plumber("POST", "/api/jobs/" + id + "/quotes", {
      price: 90, scope: ["Replace washer"], date: "2026-12-20", time: "11:00", depositType: "none"
    });
    assert.equal((await pat("POST", "/api/jobs/" + id + "/approve", {
      quoteId: quote.json.quoteId,
      confirmOwnerAuthority: true
    })).status, 200);

    const db = server.app.locals.db;
    const building = await db.prepare("SELECT * FROM buildings WHERE id = ?").get(shopId);
    await plumber("POST", "/api/jobs/" + id + "/arrival", { status: "arrived", lat: building.lat, lng: building.lng });
    await plumber("POST", "/api/jobs/" + id + "/safety", { answers: ["yes", "yes", "yes", "yes", "yes"] });
    await plumber("POST", "/api/jobs/" + id + "/start", {});
    for (let n = 0; n < 3; n += 1) {
      await plumber("POST", "/api/jobs/" + id + "/evidence", { stage: "before", kind: "photo", lat: building.lat, lng: building.lng, data: TINY_JPEG });
      await plumber("POST", "/api/jobs/" + id + "/evidence", { stage: "after", kind: "photo", lat: building.lat, lng: building.lng, data: TINY_JPEG });
    }
    await plumber("POST", "/api/jobs/" + id + "/evidence", { stage: "after", kind: "video", lat: building.lat, lng: building.lng, data: MINIMAL_MP4 });
    await plumber("POST", "/api/jobs/" + id + "/submit-work", {});

    assert.equal((await pat("POST", "/api/jobs/" + id + "/challenge-evidence", { data: TINY_JPEG })).status, 201);
    await pat("POST", "/api/jobs/" + id + "/challenge", { items: ["Replace washer"], note: "Still wet" });
    db.prepare("UPDATE jobs SET stage = 'released', approved_cents = 9000, closed_at = ? WHERE id = ?").run("2026-10-20T00:00:00.000Z", id);

    const row = await db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
    const lines = await fixRequestReportLines(db, row, server.base);
    assert.ok(lines.some(line => line.includes("72-hour")));
    assert.ok(lines.some(line => line.includes("First fix request")));
    assert.ok(lines.some(line => line.includes("Still wet")));
    assert.ok(lines.some(line => line.includes("Manager photos")));

    const report = await pat("GET", "/api/jobs/" + id + "/job-report");
    assert.equal(report.status, 200);
    assert.match(report.text, /Fix and re-clean requests/);
    assert.match(report.text, /First fix request/);
    assert.match(report.text, /Manager photos/);
    assert.match(report.text, /evidence\//);
  } finally {
    await server.close();
  }
});