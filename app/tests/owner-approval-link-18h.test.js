import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { client, lastLink, startApp } from "./helpers.js";
import { SAFETY_SCHEMA_VERSION } from "../src/db-safety.js";
import { expireOwnerApprovalLinks } from "../src/owner-approval-links.js";

function outbox(server) {
  return fs.readFileSync(server.config.outboxPath, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

async function signIn(api, server, details) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  await api("GET", link.slice(link.indexOf("/api/")));
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
}

test("owner approval link works once, records approval, and hides private data when invalid", async () => {
  const server = await startApp({ securityGate: true });
  const pat = client(server.base);
  const plumber = client(server.base);
  const stranger = client(server.base);
  try {
    await signIn(pat, server, {
      kind: "manager", role: "property_manager", name: "Pat Ellis", email: "pat@18h.example",
      mobile: "0418333444", password: "Harbour1", confirm: "Harbour1", agree: true
    });
    await pat("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "bank", businessName: "Pat Lettings" });
    const shopId = (await pat("POST", "/api/buildings", {
      name: "Chapel Shop", streetNumber: "12", street: "Chapel Street", suburb: "Prahran", postcode: "3181"
    })).json.building.id;
    await pat("PATCH", "/api/buildings/" + shopId, { ownerName: "Ada Owner", ownerEmail: "ada@owner.example", tier1: 999, tier2: 4999, tier3: 30000, q1: 1, q2: 2, q3: 3 });
    const job = await pat("POST", "/api/jobs", { buildingId: shopId, title: "Shop tap", area: "Kitchen", tradeId: "plumbing" });
    await signIn(plumber, server, {
      kind: "contractor", name: "Sam Okonkwo", businessName: "Sam Plumbing", email: "sam@18h.example",
      mobile: "0400222333", password: "Pipes123", confirm: "Pipes123", agree: true
    });
    await plumber("PATCH", "/api/me/work", { trades: ["plumbing"], basePostcode: "3181" });
    const quote = await plumber("POST", "/api/jobs/" + job.json.job.id + "/quotes", {
      price: 150, scope: ["Replace washer"], date: "2026-12-15", time: "11:00", depositType: "none"
    });

    assert.notEqual((await stranger("GET", "/api/jobs/" + job.json.job.id + "/quotes/" + quote.json.quoteId + "/owner-approval-preview")).status, 200);

    const preview = await pat("GET", "/api/jobs/" + job.json.job.id + "/quotes/" + quote.json.quoteId + "/owner-approval-preview");
    assert.equal(preview.status, 200);
    assert.equal(preview.json.preview.quote.amountCents, 15000);

    const before = outbox(server).length;
    const sent = await pat("POST", "/api/jobs/" + job.json.job.id + "/quotes/" + quote.json.quoteId + "/owner-approval-link", {
      ownerEmail: "ada@owner.example",
      expiryDays: 7
    });
    assert.equal(sent.status, 201);
    const letter = outbox(server).slice(before).find(m => m.to === "ada@owner.example");
    assert.ok(letter);
    const url = sent.json.devLink || (letter.text.match(/https?:\/\/\S+/) || [])[0];
    assert.ok(url);
    const token = new URL(url).searchParams.get("token");
    assert.ok(token);

    const view = await stranger("GET", "/api/owner-approval-links/preview?token=" + encodeURIComponent(token));
    assert.equal(view.status, 200);
    assert.equal(view.json.quoteAmountCents, 15000);
    assert.equal(JSON.stringify(view.json).includes("sam@18h"), false);

    const bad = await stranger("GET", "/api/owner-approval-links/preview?token=not-a-real-token");
    assert.equal(bad.status, 404);
    assert.equal(JSON.stringify(bad.json).includes("Shop tap"), false);

    const approved = await stranger("POST", "/api/owner-approval-links/respond", {
      token,
      choice: "approve",
      comment: "Go ahead"
    });
    assert.equal(approved.status, 200);
    const again = await stranger("POST", "/api/owner-approval-links/respond", { token, choice: "approve" });
    assert.equal(again.status, 404);

    const blocked = await pat("POST", "/api/jobs/" + job.json.job.id + "/approve", {
      quoteId: quote.json.quoteId,
      confirmOwnerAuthority: true
    });
    assert.equal(blocked.status, 200);

    const db = server.app.locals.db;
    const approval = await db.prepare("SELECT * FROM property_owner_approvals WHERE building_id = ? AND quote_id = ?").get(shopId, quote.json.quoteId);
    assert.equal(approval.status, "received");
    assert.equal(approval.approved_amount_cents, 15000);

    const expiredReq = await pat("POST", "/api/jobs/" + job.json.job.id + "/quotes/" + quote.json.quoteId + "/owner-approval-link", { ownerEmail: "ada@owner.example" });
    assert.equal(expiredReq.status, 400);

    const job2 = await pat("POST", "/api/jobs", { buildingId: shopId, title: "Second tap", area: "Kitchen", tradeId: "plumbing" });
    const quote2 = await plumber("POST", "/api/jobs/" + job2.json.job.id + "/quotes", {
      price: 80, scope: ["Washer"], date: "2026-12-20", time: "10:00", depositType: "none"
    });
    const link2 = await pat("POST", "/api/jobs/" + job2.json.job.id + "/quotes/" + quote2.json.quoteId + "/owner-approval-link", { ownerEmail: "ada@owner.example", expiryDays: 1 });
    assert.equal(link2.status, 201);
    const req2 = await db.prepare("SELECT id FROM owner_approval_link_requests WHERE quote_id = ?").get(quote2.json.quoteId);
    await db.prepare("UPDATE owner_approval_link_requests SET expires_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", req2.id);
    assert.equal(await expireOwnerApprovalLinks(db, server.app.locals.mail, server.config, new Date("2020-01-02T00:00:00.000Z")), 1);
    const url2 = link2.json.devLink || (outbox(server).slice(before).find(m => m.text.includes("Second tap"))?.text.match(/https?:\/\/\S+/) || [])[0];
    const token2 = url2 ? new URL(url2).searchParams.get("token") : "";
    const stale = await stranger("GET", "/api/owner-approval-links/preview?token=" + encodeURIComponent(token2 || "x"));
    assert.equal(stale.status, 404);

    assert.equal(db.prepare("PRAGMA user_version").get().user_version, SAFETY_SCHEMA_VERSION);
  } finally {
    await server.close();
  }
});