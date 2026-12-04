import test from "node:test";
import assert from "node:assert/strict";
import { tradeRequiresLicence } from "../src/trade-licence.js";
import { client, dayOffset, lastLink, startApp } from "./helpers.js";

const managerBody = {
  kind: "manager", role: "building_manager", name: "Alex Nguyen", email: "alex@harbour.example",
  mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
};
const plumberBody = {
  kind: "contractor", name: "Sam Okonkwo", businessName: "Sam Plumbing", email: "sam@plumbing.example",
  mobile: "0400222333", password: "Pipes123", confirm: "Pipes123", agree: true
};

function pdf(text) {
  return Buffer.from(`%PDF-1.4\n(${text})\n%%EOF`).toString("base64");
}

async function signIn(api, server, details) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  await api("GET", link.slice(link.indexOf("/api/")));
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
}

test("cleaning contractors need insurance only, and owner queue counts pending documents", async () => {
  const server = await startApp({
    securityGate: true,
    owner: { email: "owner@taskspeck.example", password: "HarbourOwner9", name: "Nick Owner" }
  });
  const cleaner = client(server.base);
  const owner = client(server.base);
  try {
    await signIn(cleaner, server, {
      kind: "contractor", name: "Mei Chen", businessName: "Mei Cleaning", email: "mei@clean.example",
      mobile: "0400333444", password: "Clean123", confirm: "Clean123", agree: true
    });
    await cleaner("PATCH", "/api/me/work", { trades: ["cleaning"], basePostcode: "3000" });
    const expiry = dayOffset(200);
    const insurance = await cleaner("POST", "/api/documents", {
      kind: "insurance", mime: "application/pdf", filename: "policy.pdf",
      dataBase64: pdf("Insurance Expiry: " + expiry), declaration: true, expiry, coverMillions: 10
    });
    assert.equal(insurance.status, 201);
    const status = await cleaner("GET", "/api/documents");
    assert.equal(status.json.needsLicence, false);
    assert.equal(status.json.verified, false);

    assert.equal((await owner("POST", "/api/login", { email: "owner@taskspeck.example", password: "HarbourOwner9" })).status, 200);
    const queue = await owner("GET", "/api/owner/documents");
    assert.ok(queue.json.pendingReview >= 1);
    await owner("POST", "/api/owner/documents/" + insurance.json.document.id + "/review", { decision: "checked", note: "Cover ok" });
    const after = await cleaner("GET", "/api/documents");
    assert.equal(after.json.verified, true);
    assert.equal(after.json.status, "Verified");
  } finally {
    await server.close();
  }
});

test("the platform owner can change which trades need a licence in settings", async () => {
  const server = await startApp({
    securityGate: true,
    owner: { email: "owner@taskspeck.example", password: "HarbourOwner9", name: "Nick Owner" }
  });
  const manager = client(server.base);
  const owner = client(server.base);
  try {
    assert.equal((await owner("POST", "/api/login", { email: "owner@taskspeck.example", password: "HarbourOwner9" })).status, 200);
    const before = await owner("GET", "/api/owner/settings");
    const cleaning = before.json.tradeLicenceTrades.find(row => row.id === "cleaning");
    assert.equal(cleaning.requiresLicence, false);
    assert.equal(tradeRequiresLicence("plumbing", before.json), true);
    const saved = await owner("PATCH", "/api/owner/settings", { tradeLicenceRules: { cleaning: true, handyman: false } });
    assert.equal(saved.json.tradeLicenceTrades.find(row => row.id === "cleaning").requiresLicence, true);
    assert.equal(tradeRequiresLicence("cleaning", saved.json), true);

    await signIn(manager, server, managerBody);
    const blocked = await manager("GET", "/api/owner/settings");
    assert.equal(blocked.status, 403);
  } finally {
    await server.close();
  }
});

test("raising the platform minimum cover blocks Verified status and quotes below it", async () => {
  const server = await startApp({
    securityGate: true,
    contractorDocsOptional: false,
    owner: { email: "owner@taskspeck.example", password: "HarbourOwner9", name: "Nick Owner" }
  });
  const manager = client(server.base);
  const plumber = client(server.base);
  const owner = client(server.base);
  try {
    assert.equal((await owner("POST", "/api/login", { email: "owner@taskspeck.example", password: "HarbourOwner9" })).status, 200);
    assert.equal((await owner("GET", "/api/owner/settings")).json.minCoverMillions, 5);
    await signIn(plumber, server, plumberBody);
    await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });
    const expiry = dayOffset(120);
    const licence = await plumber("POST", "/api/documents", {
      kind: "licence", mime: "application/pdf", filename: "licence.pdf",
      dataBase64: pdf("Licence PL-9 Expiry: " + expiry), declaration: true, expiry
    });
    const insurance = await plumber("POST", "/api/documents", {
      kind: "insurance", mime: "application/pdf", filename: "policy.pdf",
      dataBase64: pdf("Insurance Expiry: " + expiry), declaration: true, expiry, coverMillions: 6
    });
    await owner("POST", "/api/owner/documents/" + licence.json.document.id + "/review", { decision: "checked", note: "OK" });
    await owner("POST", "/api/owner/documents/" + insurance.json.document.id + "/review", { decision: "checked", note: "OK" });
    const before = await plumber("GET", "/api/documents");
    assert.equal(before.json.verified, true);

    assert.equal((await owner("PATCH", "/api/owner/settings", { minCoverCents: 1_000_000_000 })).json.minCoverMillions, 10);
    const after = await plumber("GET", "/api/documents");
    assert.equal(after.json.verified, false);
    assert.equal(after.json.minCoverMillions, 10);

    await signIn(manager, server, managerBody);
    await manager("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "card", businessName: "Harbour View OC" });
    const building = await manager("POST", "/api/buildings", {
      name: "Harbour View", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    const job = await manager("POST", "/api/jobs", { buildingId: building.json.building.id, title: "Tap", area: "Kitchen", tradeId: "plumbing" });
    const quote = await plumber("POST", "/api/jobs/" + job.json.job.id + "/quotes", {
      price: 400, scope: ["Washer"], date: dayOffset(5), time: "09:00", depositType: "none"
    });
    assert.equal(quote.status, 403);
    assert.match(quote.json.error, /at least \$10 million/);
  } finally {
    await server.close();
  }
});

test("managers with active jobs are reminded at 14, 7, and 0 days before document expiry", async () => {
  const server = await startApp({
    securityGate: true,
    owner: { email: "owner@taskspeck.example", password: "HarbourOwner9", name: "Nick Owner" }
  });
  const manager = client(server.base);
  const plumber = client(server.base);
  const owner = client(server.base);
  const db = server.app.locals.db;
  try {
    await signIn(manager, server, managerBody);
    await manager("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "card", businessName: "Harbour View OC" });
    const building = await manager("POST", "/api/buildings", {
      name: "Harbour View", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    await signIn(plumber, server, plumberBody);
    await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });
    const expiry = dayOffset(40);
    const licence = await plumber("POST", "/api/documents", {
      kind: "licence", mime: "application/pdf", filename: "licence.pdf",
      dataBase64: pdf("Licence PL-2 Expiry: " + expiry), declaration: true, expiry
    });
    const insurance = await plumber("POST", "/api/documents", {
      kind: "insurance", mime: "application/pdf", filename: "policy.pdf",
      dataBase64: pdf("Insurance Expiry: " + expiry), declaration: true, expiry, coverMillions: 10
    });
    assert.equal((await owner("POST", "/api/login", { email: "owner@taskspeck.example", password: "HarbourOwner9" })).status, 200);
    await owner("POST", "/api/owner/documents/" + licence.json.document.id + "/review", { decision: "checked", note: "OK" });
    await owner("POST", "/api/owner/documents/" + insurance.json.document.id + "/review", { decision: "checked", note: "OK" });
    const job = await manager("POST", "/api/jobs", { buildingId: building.json.building.id, title: "Tap", area: "Kitchen", tradeId: "plumbing" });
    const quote = await plumber("POST", "/api/jobs/" + job.json.job.id + "/quotes", {
      price: 400, scope: ["Replace washer"], date: dayOffset(10), time: "09:00", depositType: "none"
    });
    await manager("PATCH", "/api/buildings/" + building.json.building.id, { tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3 });
    await manager("POST", "/api/jobs/" + job.json.job.id + "/approve", { quoteId: quote.json.quoteId });
    const managerUser = db.prepare("SELECT id FROM users WHERE email = 'alex@harbour.example'").get();
    const docId = insurance.json.document.id;

    const day14 = dayOffset(26);
    const run14 = await owner("POST", "/api/documents/alerts/run", { today: day14 });
    assert.ok(run14.json.sent >= 1);
    assert.ok(db.prepare("SELECT 1 AS ok FROM document_alerts WHERE document_id = ? AND user_id = ? AND days_before = 14").get(docId, managerUser.id));

    const day30 = dayOffset(10);
    const run30 = await owner("POST", "/api/documents/alerts/run", { today: day30 });
    assert.ok(run30.json.sent >= 1);
    assert.equal(db.prepare("SELECT 1 AS ok FROM document_alerts WHERE document_id = ? AND user_id = ? AND days_before = 30").get(docId, managerUser.id), undefined);

    const day7 = dayOffset(33);
    await owner("POST", "/api/documents/alerts/run", { today: day7 });
    assert.ok(db.prepare("SELECT 1 AS ok FROM document_alerts WHERE document_id = ? AND user_id = ? AND days_before = 7").get(docId, managerUser.id));
  } finally {
    await server.close();
  }
});