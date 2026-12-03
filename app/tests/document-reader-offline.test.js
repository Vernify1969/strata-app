import test from "node:test";
import assert from "node:assert/strict";
import { client, lastLink, startApp } from "./helpers.js";
import { closeReader, readDocumentBytes } from "../src/documents.js";

function pdf(text) {
  return Buffer.from(`%PDF-1.4\n(${text})\n%%EOF`).toString("base64");
}

async function signIn(api, server, details) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  await api("GET", link.slice(link.indexOf("/api/")));
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
}

test("the document reader uses local files only and explains when text cannot be read", async () => {
  const plain = await readDocumentBytes(Buffer.from("%PDF-1.4\n(Licence: OFF-1 Expiry: 2029-05-01)\n%%EOF"), "application/pdf");
  assert.equal(plain.textFound, true);
  assert.equal(plain.suggestedExpiry, "2029-05-01");
  assert.equal(plain.readerBlocksJobs, false);

  const unreadable = await readDocumentBytes(Buffer.from("%PDF-1.4\n%%EOF"), "application/pdf");
  assert.equal(unreadable.textFound, false);
  assert.match(unreadable.note, /could not read|Type the expiry/i);
  assert.equal(unreadable.readerBlocksJobs, false);

  const prior = process.env.DOCUMENT_READER_DISABLE_OCR;
  process.env.DOCUMENT_READER_DISABLE_OCR = "1";
  await closeReader();
  try {
    const noOcr = await readDocumentBytes(Buffer.from("not-a-real-image"), "image/png");
    assert.equal(noOcr.textFound, false);
    assert.equal(noOcr.readerStatus, "unavailable");
    assert.match(noOcr.note, /not available|not blocked/i);
  } finally {
    if (prior === undefined) delete process.env.DOCUMENT_READER_DISABLE_OCR;
    else process.env.DOCUMENT_READER_DISABLE_OCR = prior;
    await closeReader();
  }
});

test("a contractor can still quote when OCR is off and the upload could not be read", async () => {
  const prior = process.env.DOCUMENT_READER_DISABLE_OCR;
  process.env.DOCUMENT_READER_DISABLE_OCR = "1";
  await closeReader();
  const server = await startApp({ securityGate: true });
  const manager = client(server.base);
  const plumber = client(server.base);
  try {
    await signIn(manager, server, {
      kind: "manager", role: "building_manager", name: "Alex Nguyen", email: "alex@harbour.example",
      mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
    });
    await manager("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "bank", businessName: "Harbour OC" });
    const building = await manager("POST", "/api/buildings", {
      name: "Harbour View", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    await manager("PATCH", "/api/buildings/" + building.json.building.id, { tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3 });
    const job = await manager("POST", "/api/jobs", { buildingId: building.json.building.id, title: "Tap", area: "Kitchen", tradeId: "plumbing" });

    await signIn(plumber, server, {
      kind: "contractor", name: "Sam Okonkwo", businessName: "Sam Plumbing", email: "sam@plumbing.example",
      mobile: "0400222333", password: "Pipes123", confirm: "Pipes123", agree: true
    });
    await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });
    const expiry = "2029-12-01";
    const saved = await plumber("POST", "/api/documents", {
      kind: "licence",
      mime: "image/png",
      filename: "licence.png",
      dataBase64: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64").toString("base64"),
      declaration: true,
      expiry,
      licenceNumber: "MANUAL-1"
    });
    assert.equal(saved.status, 201);
    assert.equal(saved.json.suggestions.textFound, false);
    assert.match(saved.json.suggestions.note, /not available|could not read|Type the expiry/i);
    assert.equal(saved.json.suggestions.readerBlocksJobs, false);
    const quote = await plumber("POST", "/api/jobs/" + job.json.job.id + "/quotes", {
      price: 180, scope: ["Washer"], date: "2026-12-02", time: "09:00", depositType: "none"
    });
    assert.equal(quote.status, 201);
  } finally {
    await server.close();
    if (prior === undefined) delete process.env.DOCUMENT_READER_DISABLE_OCR;
    else process.env.DOCUMENT_READER_DISABLE_OCR = prior;
    await closeReader();
  }
});