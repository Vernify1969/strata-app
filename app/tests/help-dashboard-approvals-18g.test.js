import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { newId } from "../src/ids.js";
import { client, lastLink, startApp } from "./helpers.js";
import { SAFETY_SCHEMA_VERSION } from "../src/db-safety.js";

function outbox(server) {
  return fs.readFileSync(server.config.outboxPath, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

async function signIn(api, server, details) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  await api("GET", link.slice(link.indexOf("/api/")));
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
}

const evidencePdf = Buffer.from("%PDF-1.4\n(owner approval)\n%%EOF").toString("base64");

test("help form, owner dashboard, and property owner approval gates", async () => {
  const server = await startApp({
    securityGate: true,
    owner: { email: "owner@18g.example", password: "HarbourOwner9", name: "Nick Owner" }
  });
  const manager = client(server.base);
  const pat = client(server.base);
  const plumber = client(server.base);
  const owner = client(server.base);
  try {
    await signIn(manager, server, {
      kind: "manager", role: "building_manager", name: "Alex Nguyen", email: "alex@18g.example",
      mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
    });
    await manager("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "bank", businessName: "Harbour OC" });
    assert.equal((await owner("POST", "/api/login", { email: "owner@18g.example", password: "HarbourOwner9" })).status, 200);

    const help = await manager("GET", "/api/help");
    assert.equal(help.status, 200);
    assert.ok((help.json.questions || []).length >= 1);

    assert.equal((await manager("GET", "/api/owner/dashboard")).status, 403);
    const supportBad = await manager("POST", "/api/support-enquiries", { category: "general", description: "short" });
    assert.equal(supportBad.status, 400);
    const beforeOutbox = outbox(server).length;
    const support = await manager("POST", "/api/support-enquiries", {
      category: "technical",
      description: "The jobs list on my phone does not refresh after I sign in."
    });
    assert.equal(support.status, 201);
    assert.match(support.json.reference, /^SUP-/);
    const letters = outbox(server).slice(beforeOutbox);
    assert.ok(letters.some(m => m.to === "owner@18g.example" && m.text.includes(support.json.reference)));
    assert.ok(letters.some(m => m.to === "alex@18g.example" && m.text.includes(support.json.reference)));

    const db = server.app.locals.db;
    const buildingId = (await manager("POST", "/api/buildings", {
      name: "Harbour Tower", streetNumber: "1", street: "Flinders", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    })).json.building.id;
    await manager("PATCH", "/api/buildings/" + buildingId, { tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3 });
    const job = await manager("POST", "/api/jobs", { buildingId, title: "Tap repair", area: "Level 1", tradeId: "plumbing" });
    await signIn(plumber, server, {
      kind: "contractor", name: "Sam Okonkwo", businessName: "Sam Plumbing", email: "sam@18g.example",
      mobile: "0400222333", password: "Pipes123", confirm: "Pipes123", agree: true
    });
    await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });
    const quote = await plumber("POST", "/api/jobs/" + job.json.job.id + "/quotes", {
      price: 200, scope: ["Replace washer"], date: "2026-12-10", time: "09:00", depositType: "none"
    });
    assert.equal((await manager("POST", "/api/jobs/" + job.json.job.id + "/approve", { quoteId: quote.json.quoteId })).status, 200);

    const payDay = "2026-12-10";
    const orgId = db.prepare("SELECT organisation_id FROM jobs WHERE id = ?").get(job.json.job.id).organisation_id;
    db.prepare(`INSERT INTO payments (id, job_id, organisation_id, amount_cents, fee_cents, net_cents, status, idempotency_key, provider_ref, holder, created_at, kind, urgent_fee_cents, released_at, refunded_cents)
      VALUES (?, ?, ?, 20000, 3000, 17000, 'succeeded', ?, 'pi_18g', 'stripe', ?, 'full', 0, '', 0)`).run(newId(), job.json.job.id, orgId, newId(), payDay + "T10:00:00.000Z");

    const dash = await owner("GET", "/api/owner/dashboard?from=" + payDay + "&to=" + payDay);
    assert.equal(dash.status, 200);
    assert.equal(dash.json.transactionValueCents, 20000);
    assert.equal(dash.json.platformFeeRevenueCents, 3000);
    assert.equal(dash.json.grossPaymentsCents, 20000);
    const csv = await owner("GET", "/api/owner/dashboard.csv?from=" + payDay + "&to=" + payDay);
    assert.equal(csv.status, 200);
    assert.match(csv.text, /20000/);

    const openSupport = await owner("GET", "/api/owner/support-enquiries");
    assert.equal(openSupport.status, 200);
    const row = openSupport.json.enquiries.find(e => e.reference === support.json.reference);
    assert.ok(row);
    assert.equal((await owner("POST", "/api/owner/support-enquiries/" + row.id + "/resolve", {})).status, 200);

    await signIn(pat, server, {
      kind: "manager", role: "property_manager", name: "Pat Ellis", email: "pat@18g.example",
      mobile: "0418333444", password: "Harbour1", confirm: "Harbour1", agree: true
    });
    await pat("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "bank", businessName: "Pat Lettings" });
    const shopId = (await pat("POST", "/api/buildings", {
      name: "Chapel Shop", streetNumber: "12", street: "Chapel Street", suburb: "Prahran", postcode: "3181"
    })).json.building.id;
    const rentJob = await pat("POST", "/api/jobs", { buildingId: shopId, title: "Shop tap", area: "Kitchen", tradeId: "plumbing" });
    const rentQuote = await plumber("POST", "/api/jobs/" + rentJob.json.job.id + "/quotes", {
      price: 150, scope: ["Washer"], date: "2026-12-11", time: "11:00", depositType: "none"
    });
    const blocked = await pat("POST", "/api/jobs/" + rentJob.json.job.id + "/approve", { quoteId: rentQuote.json.quoteId });
    assert.equal(blocked.status, 400);
    const blocked2 = await pat("POST", "/api/jobs/" + rentJob.json.job.id + "/approve", {
      quoteId: rentQuote.json.quoteId,
      confirmOwnerAuthority: true
    });
    assert.equal(blocked2.status, 400);

    const recorded = await pat("POST", "/api/buildings/" + shopId + "/owner-approvals", {
      status: "received",
      approvedAmount: 200,
      approvedOn: "2026-12-01",
      jobId: rentJob.json.job.id,
      evidenceData: "data:application/pdf;base64," + evidencePdf,
      evidenceName: "owner-email.pdf"
    });
    assert.equal(recorded.status, 201);
    const ok = await pat("POST", "/api/jobs/" + rentJob.json.job.id + "/approve", {
      quoteId: rentQuote.json.quoteId,
      confirmOwnerAuthority: true
    });
    assert.equal(ok.status, 200);

    assert.equal((await manager("GET", "/api/buildings/" + shopId + "/owner-approvals")).status, 403);

    const approvals = await pat("GET", "/api/buildings/" + shopId + "/owner-approvals");
    assert.equal(approvals.status, 200);
    assert.equal(approvals.json.approvals.length, 1);
    assert.equal(approvals.json.approvals[0].status, "received");

    assert.equal(db.prepare("PRAGMA user_version").get().user_version, SAFETY_SCHEMA_VERSION);
  } finally {
    await server.close();
  }
});