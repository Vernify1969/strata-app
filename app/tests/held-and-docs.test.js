import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Stripe from "stripe";
import { alertDay, closeReader, fileIsSafe, readDocumentBytes } from "../src/documents.js";
import { client, dayOffset, lastLink, startApp } from "./helpers.js";

const WEBHOOK_SECRET = "whsec_test_secret";

function signedEvent(event) {
  const payload = JSON.stringify(event);
  const header = new Stripe("sk_test_webhook_only").webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
  return { payload, header };
}

async function signIn(api, server, details) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  await api("GET", link.slice(link.indexOf("/api/")));
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
}

const managerBody = {
  kind: "manager", role: "building_manager", name: "Alex Nguyen", email: "alex@harbour.example",
  mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
};
const plumberBody = {
  kind: "contractor", name: "Sam Okonkwo", businessName: "Sam Plumbing", email: "sam@plumbing.example",
  mobile: "0400222333", password: "Pipes123", confirm: "Pipes123", agree: true
};

async function openJob(server, urgency = "standard") {
  const manager = client(server.base);
  const plumber = client(server.base);
  await signIn(manager, server, managerBody);
  await manager("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "card", businessName: "Harbour View OC" });
  const building = await manager("POST", "/api/buildings", {
    name: "Harbour View", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
  });
  assert.equal((await manager("PATCH", "/api/buildings/" + building.json.building.id, { tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3 })).status, 200);
  const job = await manager("POST", "/api/jobs", {
    buildingId: building.json.building.id, title: "Tap", area: "Kitchen", tradeId: "plumbing", urgency
  });
  await signIn(plumber, server, plumberBody);
  await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });
  return { manager, plumber, jobId: job.json.job.id };
}

test("held money is not released before the job is complete, and the commission stays", async () => {
  const server = await startApp({ securityGate: true, commissionPercent: 10, stripeWebhookSecret: WEBHOOK_SECRET });
  try {
    const { manager, jobId } = await openJob(server);
    const sam2 = client(server.base);
    await signIn(sam2, server, { ...plumberBody, email: "sam2@plumbing.example" });
    await sam2("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });
    const quote = await sam2("POST", "/api/jobs/" + jobId + "/quotes", {
      price: 400, scope: ["Replace the washer"], date: "2026-11-20", time: "09:00", depositType: "25"
    });
    const approved = await manager("POST", "/api/jobs/" + jobId + "/approve", { quoteId: quote.json.quoteId });
    assert.equal(approved.json.urgentFeeCents, 0);
    assert.equal(approved.json.commissionPercent, 10);
    const first = await manager("POST", "/api/jobs/" + jobId + "/payments", { idempotencyKey: "hold-deposit-1" });
    assert.equal(first.json.paid, false);
    assert.equal(first.json.released, false);
    assert.equal(first.json.feeCents, 1000);
    assert.equal(first.json.feeCents + first.json.netCents, first.json.amountCents);
    const early = await manager("POST", "/api/jobs/" + jobId + "/release", {});
    assert.equal(early.status, 400);
    const signed = signedEvent({
      id: "evt_hold",
      type: "payment_intent.succeeded",
      data: { object: { id: "pi_hold", metadata: { paymentId: first.json.id }, status: "succeeded" } }
    });
    const paid = await fetch(server.base + "/api/stripe/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": signed.header },
      body: signed.payload
    });
    assert.equal((await paid.json()).status, "succeeded");
    const still = await manager("POST", "/api/jobs/" + jobId + "/release", {});
    assert.equal(still.status, 400);
    const coords = server.app.locals.db.prepare("SELECT buildings.lat, buildings.lng FROM buildings JOIN jobs ON jobs.building_id = buildings.id WHERE jobs.id = ?").get(jobId);
    assert.equal((await sam2("POST", "/api/login", { email: "sam2@plumbing.example", password: plumberBody.password })).status, 200);
    assert.equal((await sam2("POST", "/api/jobs/" + jobId + "/arrival", { status: "arrived", lat: coords.lat, lng: coords.lng })).status, 200);
    const db = server.app.locals.db;
    db.prepare("UPDATE jobs SET arrival_release_due_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), jobId);
    const { releaseDueArrivalDeposits } = await import("../src/maintenance.js");
    assert.equal(await releaseDueArrivalDeposits(db, server.config, new Date()), 1);
    const row = server.app.locals.db.prepare("SELECT transfer_ref, fee_cents, released_at FROM payments WHERE id = ?").get(first.json.id);
    assert.ok(row.released_at);
    assert.match(row.transfer_ref, /^tr_test_/);
    assert.equal(row.fee_cents, 1000);
  } finally {
    await server.close();
  }
});

test("an after-hours job shows the extra fee before approval", async () => {
  const server = await startApp({ securityGate: true });
  try {
    const { manager, plumber, jobId } = await openJob(server, "after_hours");
    const quote = await plumber("POST", "/api/jobs/" + jobId + "/quotes", {
      price: 400, scope: ["Replace the washer"], date: "2026-11-20", time: "09:00", depositType: "none"
    });
    const approved = await manager("POST", "/api/jobs/" + jobId + "/approve", { quoteId: quote.json.quoteId });
    assert.equal(approved.json.urgent, true);
    assert.equal(approved.json.urgentFeeCents, 2500);
    assert.equal(approved.json.shownBeforeApproval, true);
  } finally {
    await server.close();
  }
});

test("the apartment fee is stored and switched off", async () => {
  const server = await startApp({
    owner: { email: "owner@taskspeck.example", password: "HarbourOwner9", name: "Nick Owner" }
  });
  const owner = client(server.base);
  try {
    assert.equal((await owner("POST", "/api/login", { email: "owner@taskspeck.example", password: "HarbourOwner9" })).status, 200);
    const settings = await owner("GET", "/api/owner/settings");
    assert.equal(settings.json.apartmentFeeEnabled, false);
    assert.equal(settings.json.apartmentFeeCharged, false);
    const turned = await owner("PATCH", "/api/owner/settings", { apartmentFeeCents: 500, apartmentFeeEnabled: false });
    assert.equal(turned.json.apartmentFeeEnabled, false);
    assert.equal(server.app.locals.db.prepare("SELECT COUNT(*) AS n FROM payments").get().n, 0);
  } finally {
    await server.close();
  }
});

function pdf(text) {
  return Buffer.from(`%PDF-1.4\n(${text})\n%%EOF`).toString("base64");
}

test("an expired document blocks new offers, alerts go out at 30, 7 and 0 days, and files stay private", async () => {
  const read = await readDocumentBytes(Buffer.from("%PDF-1.4\n(Licence: CDB-99 Expiry: 2027-06-01)\n%%EOF"), "application/pdf");
  assert.equal(read.suggestedExpiry, "2027-06-01");
  assert.equal(read.suggestedNumber, "CDB-99");
  const expiry = dayOffset(40);
  const day30 = dayOffset(10);
  const day7 = dayOffset(33);
  const dayNone = dayOffset(11);
  assert.equal(alertDay(expiry, day30), 30);
  assert.equal(alertDay(expiry, day7), 7);
  assert.equal(alertDay(expiry, expiry), 0);
  assert.equal(alertDay(expiry, dayNone), null);

  const server = await startApp({
    securityGate: true,
    owner: { email: "owner@taskspeck.example", password: "HarbourOwner9", name: "Nick Owner" }
  });
  const manager = client(server.base);
  const plumber = client(server.base);
  const stranger = client(server.base);
  const otherTrade = client(server.base);
  const owner = client(server.base);
  try {
    await signIn(manager, server, managerBody);
    await manager("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "card", businessName: "Harbour View OC" });
    const building = await manager("POST", "/api/buildings", {
      name: "Harbour View", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    await signIn(plumber, server, plumberBody);
    await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });
    const refused = await plumber("POST", "/api/documents", {
      kind: "licence", mime: "application/pdf", filename: "licence.pdf", dataBase64: pdf("Licence: CDB-99 Expiry: 2020-01-01"), declaration: false
    });
    assert.equal(refused.status, 400);
    const expired = await plumber("POST", "/api/documents", {
      kind: "licence", mime: "application/pdf", filename: "licence.pdf",
      dataBase64: pdf("Licence: CDB-99 Expiry: 2020-01-01"), declaration: true, expiry: "2020-01-01"
    });
    assert.equal(expired.status, 201);
    assert.match(expired.json.badge, /Pending verification|Waiting for owner check/);
    assert.equal(expired.json.register.available, false);
    const job = await manager("POST", "/api/jobs", {
      buildingId: building.json.building.id, title: "Tap", area: "Kitchen", tradeId: "plumbing"
    });
    const blocked = await plumber("POST", "/api/jobs/" + job.json.job.id + "/quotes", {
      price: 400, scope: ["Replace the washer"], date: "2026-11-20", time: "09:00", depositType: "none"
    });
    assert.equal(blocked.status, 403);
    assert.match(blocked.json.error, /expired/);
    const lowCover = await plumber("POST", "/api/documents", {
      kind: "insurance", mime: "application/pdf", filename: "policy.pdf",
      dataBase64: pdf("Insurance Expiry: " + expiry), declaration: true, expiry, coverMillions: 2
    });
    assert.equal(lowCover.status, 400);
    const current = await plumber("POST", "/api/documents", {
      kind: "licence", mime: "application/pdf", filename: "licence.pdf",
      dataBase64: pdf("Licence: CDB-99 Expiry: " + expiry), declaration: true
    });
    assert.equal((await plumber("POST", "/api/documents", {
      kind: "insurance", mime: "application/pdf", filename: "policy.pdf",
      dataBase64: pdf("Insurance Expiry: " + expiry), declaration: true, expiry, coverMillions: 10
    })).status, 201);
    assert.equal(current.json.suggestions.suggestedExpiry, expiry);
  const licId = (await plumber("GET", "/api/documents")).json.documents.find(d => d.kind === "licence").id;
  const insId = (await plumber("GET", "/api/documents")).json.documents.find(d => d.kind === "insurance").id;
  assert.equal((await owner("POST", "/api/login", { email: "owner@taskspeck.example", password: "HarbourOwner9" })).status, 200);
  await owner("POST", "/api/owner/documents/" + licId + "/review", { decision: "checked", note: "OK" });
  await owner("POST", "/api/owner/documents/" + insId + "/review", { decision: "checked", note: "OK" });
    const offer = await plumber("POST", "/api/jobs/" + job.json.job.id + "/quotes", {
      price: 400, scope: ["Replace the washer"], date: "2026-11-20", time: "09:00", depositType: "none"
    });
    assert.equal(offer.status, 201);

    await signIn(stranger, server, { ...managerBody, email: "pat@other.example", name: "Pat Ellis" });
    const hidden = await stranger("GET", "/api/documents/" + current.json.document.id + "/file");
    assert.equal(hidden.status, 403);
    const seen = await manager("GET", "/api/documents/" + current.json.document.id + "/file");
    assert.equal(seen.status, 200);
    await signIn(otherTrade, server, { ...plumberBody, email: "other@plumbing.example", name: "Other Trade" });
    const rival = await otherTrade("GET", "/api/documents/" + current.json.document.id + "/file");
    assert.equal(rival.status, 403);

    assert.equal((await owner("POST", "/api/login", { email: "owner@taskspeck.example", password: "HarbourOwner9" })).status, 200);
    const day60 = dayOffset(-20);
    for (const day of [day60, day30, day7, expiry]) {
      const run = await owner("POST", "/api/documents/alerts/run", { today: day });
      assert.equal(run.status, 200);
      assert.ok(run.json.sent >= 1);
    }
    const again = await owner("POST", "/api/documents/alerts/run", { today: expiry });
    assert.equal(again.json.sent, 0);
    const notes = await plumber("GET", "/api/notifications");
    assert.ok(notes.json.notifications.length >= 3);
  } finally {
    await server.close();
  }
});

test("a photo, a scanned PDF and a Word file suggest the expiry, and a bad file is refused", async () => {
  const fixture = name => fs.readFileSync(path.join(import.meta.dirname, "fixtures", name));
  const photo = await readDocumentBytes(fixture("licence.png"), "image/png");
  assert.equal(photo.suggestedExpiry, "2027-06-01");
  assert.equal(photo.suggestedNumber, "CDB-99");
  assert.equal(photo.suggestedKind, "licence");
  const scanned = await readDocumentBytes(fixture("licence-scanned.pdf"), "application/pdf");
  assert.equal(scanned.suggestedExpiry, "2027-06-01");
  assert.equal(scanned.suggestedKind, "licence");
  const word = await readDocumentBytes(fixture("policy.docx"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.equal(word.suggestedExpiry, "2028-03-15");
  assert.equal(word.suggestedNumber, "POL-445");
  assert.equal(word.suggestedKind, "insurance");
  assert.equal(fileIsSafe(Buffer.from("MZ fake"), "image/jpeg"), false);

  const server = await startApp({ securityGate: true });
  const plumber = client(server.base);
  try {
    await signIn(plumber, server, plumberBody);
    await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });
    const program = await plumber("POST", "/api/documents", {
      kind: "licence", mime: "image/jpeg", filename: "run.exe", dataBase64: Buffer.from("MZ").toString("base64"), declaration: true, expiry: "2027-01-01"
    });
    assert.equal(program.status, 400);
    const saved = await plumber("POST", "/api/documents", {
      kind: "licence", mime: "image/png", filename: "licence.png",
      dataBase64: fixture("licence.png").toString("base64"), declaration: true
    });
    assert.equal(saved.status, 201);
    assert.equal(saved.json.document.expiry, "2027-06-01");
    const typed = await plumber("POST", "/api/documents", {
      kind: "licence", mime: "application/pdf", filename: "scan.pdf",
      dataBase64: Buffer.from("%PDF-1.4\nempty\n%%EOF").toString("base64"),
      declaration: true, expiry: "2028-01-01", licenceNumber: "TYPED-1"
    });
    assert.equal(typed.status, 201);
    assert.equal(typed.json.document.expiry, "2028-01-01");
    assert.equal(typed.json.document.licenceNumber, "TYPED-1");
    assert.equal(typed.json.suggestions.textFound, false);
  } finally {
    await server.close();
    await closeReader();
  }
});
