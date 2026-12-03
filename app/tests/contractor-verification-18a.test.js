import test from "node:test";
import assert from "node:assert/strict";
import { client, dayOffset, lastLink, startApp } from "./helpers.js";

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