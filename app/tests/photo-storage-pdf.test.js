import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { client, dayOffset, lastLink, startApp } from "./helpers.js";
import { EVIDENCE_MAX_BYTES } from "../src/evidence-media.js";
import { buildPdf } from "../src/pdf-export.js";

function tinyJpegDataUrl(padBytes = 0) {
  const body = padBytes ? Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(padBytes, 0xab), Buffer.from([0xff, 0xd9])]) : Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  return "data:image/jpeg;base64," + body.toString("base64");
}

function minimalMp4DataUrl() {
  const bytes = Buffer.from("000000186674797069736f6d0000020049736f6d69736f32617663316d703431", "hex");
  return "data:video/mp4;base64," + bytes.toString("base64");
}

async function signIn(api, server, details) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  await api("GET", link.slice(link.indexOf("/api/")));
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
}

async function bookedJob(server, alex, plumber, building) {
  const posted = await alex("POST", "/api/jobs", { buildingId: building.id, title: "Lobby tap", area: "Lobby", tradeId: "plumbing", deadline: dayOffset(30) });
  const quote = await plumber("POST", "/api/jobs/" + posted.json.job.id + "/quotes", {
    price: 180, scope: ["Replace the washer"], date: "2026-12-02", time: "09:00", depositType: "none"
  });
  assert.equal((await alex("POST", "/api/jobs/" + posted.json.job.id + "/approve", { quoteId: quote.json.quoteId })).status, 200);
  const id = posted.json.job.id;
  assert.equal((await plumber("POST", "/api/jobs/" + id + "/arrival", { status: "arrived", lat: building.lat, lng: building.lng })).status, 200);
  assert.equal((await plumber("POST", "/api/jobs/" + id + "/safety", { answers: ["yes", "yes", "yes", "yes", "yes"] })).status, 200);
  assert.equal((await plumber("POST", "/api/jobs/" + id + "/start", {})).status, 200);
  return { id, building };
}

test("buildPdf paginates long reports", () => {
  const lines = [];
  for (let i = 0; i < 90; i += 1) lines.push("Line " + i);
  const buf = buildPdf(lines);
  assert.match(buf.toString("ascii", 0, 8), /^%PDF-1/);
  const text = buf.toString("ascii");
  assert.match(text, /\/Count 3/);
  assert.match(text, /Line 89/);
});

test("job photos are stored under jobs/{id}, capped at 10 per job", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strata-photo-"));
  const server = await startApp({ root: dir, databasePath: path.join(dir, "strata.db"), outboxPath: path.join(dir, "outbox.jsonl") });
  const alex = client(server.base);
  const plumber = client(server.base);
  try {
    await signIn(alex, server, {
      kind: "manager", role: "building_manager", name: "Alex Nguyen", email: "alex@harbour.example",
      mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
    });
    await alex("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "bank", businessName: "Harbour View OC" });
    const created = await alex("POST", "/api/buildings", {
      name: "Harbour View Apartments", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 41288"
    });
    const building = created.json.building;
    await alex("PATCH", "/api/buildings/" + building.id, { tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3, captureM: 150 });
    await signIn(plumber, server, {
      kind: "contractor", name: "Sam Okonkwo", businessName: "Sam Plumbing", email: "sam@plumbing.example",
      mobile: "0400222333", password: "Pipes123", confirm: "Pipes123", agree: true
    });
    await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });
    const { id: jobId } = await bookedJob(server, alex, plumber, building);
    const capturedAt = "2026-06-01T09:15:00.000Z";
    const photo = tinyJpegDataUrl();
    const saved = await plumber("POST", "/api/jobs/" + jobId + "/evidence", {
      stage: "before", kind: "photo", lat: building.lat, lng: building.lng, data: photo, capturedAt
    });
    assert.equal(saved.status, 201);
    assert.equal(saved.json.storedAt, capturedAt);
    assert.match(saved.json.storageKey, /^jobs\//);

    const failed = await plumber("POST", "/api/jobs/" + jobId + "/evidence", {
      stage: "before", kind: "photo", lat: building.lat, lng: building.lng
    });
    assert.equal(failed.status, 400);
    assert.match(failed.json.error, /upload/i);

    const badBytes = await plumber("POST", "/api/jobs/" + jobId + "/evidence", {
      stage: "before", kind: "photo", lat: building.lat, lng: building.lng,
      data: "data:image/jpeg;base64,QUJDRA=="
    });
    assert.equal(badBytes.status, 400);

    const big = tinyJpegDataUrl(EVIDENCE_MAX_BYTES);
    const tooBig = await plumber("POST", "/api/jobs/" + jobId + "/evidence", {
      stage: "before", kind: "photo", lat: building.lat, lng: building.lng, data: big
    });
    assert.equal(tooBig.status, 400);
    assert.match(tooBig.json.error, /too large/i);

    for (let n = 0; n < 9; n += 1) {
      assert.equal((await plumber("POST", "/api/jobs/" + jobId + "/evidence", {
        stage: n % 2 ? "after" : "before", kind: "photo", lat: building.lat, lng: building.lng, data: photo
      })).status, 201);
    }
    const cap = await plumber("POST", "/api/jobs/" + jobId + "/evidence", {
      stage: "after", kind: "photo", lat: building.lat, lng: building.lng, data: photo
    });
    assert.equal(cap.status, 400);
    assert.match(cap.json.error, /10 photos/i);

    const video = await plumber("POST", "/api/jobs/" + jobId + "/evidence", {
      stage: "after", kind: "video", lat: building.lat, lng: building.lng, data: minimalMp4DataUrl()
    });
    assert.equal(video.status, 201);

    const row = server.app.locals.db.prepare("SELECT stored_name FROM job_evidence WHERE id = ?").get(saved.json.id);
    const file = path.join(path.dirname(server.config.databasePath), "photos", row.stored_name);
    assert.ok(fs.existsSync(file));
    const downloaded = await plumber("GET", "/api/jobs/" + jobId + "/evidence/" + saved.json.id);
    assert.equal(downloaded.status, 200);
    assert.equal(downloaded.headers.get("content-type"), "image/jpeg");
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("work order, quote, fee and job report export as PDF", async () => {
  const server = await startApp();
  const alex = client(server.base);
  const plumber = client(server.base);
  try {
    await signIn(alex, server, {
      kind: "manager", role: "property_manager", name: "Pat Smith", email: "pat@rental.example",
      mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
    });
    await alex("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "bank", businessName: "Pat Smith PM" });
    const created = await alex("POST", "/api/buildings", {
      name: "Harbour View Apartments", streetNumber: "42", street: "Collins Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 41288"
    });
    const building = created.json.building;
    await alex("PATCH", "/api/buildings/" + building.id, { tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3 });
    await alex("PATCH", "/api/buildings/" + building.id + "/owner-standing-limit", { ownerStandingLimit: 500 });
    await signIn(plumber, server, {
      kind: "contractor", name: "Sam Okonkwo", businessName: "Sam Plumbing", email: "sam@plumbing.example",
      mobile: "0400222333", password: "Pipes123", confirm: "Pipes123", agree: true
    });
    await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });
    const posted = await alex("POST", "/api/jobs", { buildingId: building.id, title: "Lobby tap", area: "Lobby", tradeId: "plumbing" });
    const quote = await plumber("POST", "/api/jobs/" + posted.json.job.id + "/quotes", {
      price: 180, scope: ["Replace the washer"], date: "2026-12-02", time: "09:00", depositType: "none"
    });
    const approved = await alex("POST", "/api/jobs/" + posted.json.job.id + "/approve", {
      quoteId: quote.json.quoteId,
      confirmOwnerAuthority: true
    });
    assert.equal(approved.status, 200);
    const id = posted.json.job.id;

    const orderPdf = await alex("GET", "/api/jobs/" + id + "/documents/work-order.pdf");
    assert.equal(orderPdf.status, 200);
    assert.equal(orderPdf.headers.get("content-type"), "application/pdf");
    assert.match(orderPdf.text.slice(0, 20), /%PDF/);

    const quotePdf = await alex("GET", "/api/jobs/" + id + "/documents/quote.pdf");
    assert.match(quotePdf.text, /Quote/);

    const feePdf = await plumber("GET", "/api/jobs/" + id + "/documents/fee.pdf");
    assert.match(feePdf.text, /TS-0001/);

    server.app.locals.db.prepare("UPDATE jobs SET stage = 'released' WHERE id = ?").run(id);
    const reportPdf = await alex("GET", "/api/jobs/" + id + "/job-report.pdf");
    assert.equal(reportPdf.status, 200);
    assert.equal(reportPdf.headers.get("content-type"), "application/pdf");
  } finally {
    await server.close();
  }
});