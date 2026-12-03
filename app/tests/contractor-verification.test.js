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

const plumberBody = {
  kind: "contractor", name: "Sam Okonkwo", businessName: "Sam Plumbing", email: "sam@plumbing.example",
  mobile: "0400222333", password: "Pipes123", confirm: "Pipes123", agree: true
};

test("Verified badge needs owner-approved licence and insurance at $5m or more", async () => {
  const server = await startApp({
    securityGate: true,
    contractorDocsOptional: false,
    owner: { email: "owner@taskspeck.example", password: "HarbourOwner9", name: "Nick Owner" }
  });
  const plumber = client(server.base);
  const owner = client(server.base);
  try {
    await signIn(plumber, server, plumberBody);
    await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3000" });
    const expiry = dayOffset(400);
    const licence = await plumber("POST", "/api/documents", {
      kind: "licence", mime: "application/pdf", filename: "licence.pdf",
      dataBase64: pdf("Licence PL-1 Expiry: " + expiry), declaration: true, expiry
    });
    assert.equal(licence.json.badge, "Documents checked (self-declared)");
    const insurance = await plumber("POST", "/api/documents", {
      kind: "insurance", mime: "application/pdf", filename: "policy.pdf",
      dataBase64: pdf("Insurance POL-1 Expiry: " + expiry), declaration: true, expiry, coverMillions: 10
    });
    assert.equal(insurance.status, 201);
    const status = await plumber("GET", "/api/documents");
    assert.equal(status.json.verified, false);
    assert.equal(status.json.badge, "Waiting for owner check");
    assert.equal(status.json.register.available, false);
    assert.equal(status.json.realId.enabled, false);

    assert.equal((await owner("POST", "/api/login", { email: "owner@taskspeck.example", password: "HarbourOwner9" })).status, 200);
    const checkedLicence = await owner("POST", "/api/owner/documents/" + licence.json.document.id + "/review", { decision: "checked", note: "Matches profile" });
    assert.equal(checkedLicence.json.verified, false);
    const checkedInsurance = await owner("POST", "/api/owner/documents/" + insurance.json.document.id + "/review", { decision: "checked", note: "Cover ok" });
    assert.equal(checkedInsurance.json.verified, true);
    assert.equal(checkedInsurance.json.contractorBadge, "Verified");

    const after = await plumber("GET", "/api/documents");
    assert.equal(after.json.verified, true);
    assert.equal(after.json.badge, "Verified");
    assert.ok(after.json.coverMillions >= 5);
  } finally {
    await server.close();
  }
});