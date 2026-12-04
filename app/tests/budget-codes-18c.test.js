import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { client, lastLink, startApp } from "./helpers.js";
import { newId } from "../src/ids.js";
import { summarizeJobLedger } from "../src/budget-code-spend.js";

function melbourneDay(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

function previousMonth(day) {
  const [year, month] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7);
}

async function signIn(api, server, details) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  await api("GET", link.slice(link.indexOf("/api/")));
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
}

test("budget codes aggregate ledger spend and appear on reports", async () => {
  const server = await startApp();
  const alex = client(server.base);
  const other = client(server.base);
  const plumber = client(server.base);
  const month = previousMonth(melbourneDay());
  try {
    await signIn(alex, server, {
      kind: "manager", role: "building_manager", name: "Alex Budget", email: "alex@budget18c.example",
      mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
    });
    await alex("PATCH", "/api/me", { abn: "51824753556", consent: true, payment: "bank", businessName: "Budget OC" });
    const created = await alex("POST", "/api/buildings", {
      name: "Ledger Tower", streetNumber: "1", street: "Bourke Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    const buildingId = created.json.building.id;
    const code = await alex("POST", "/api/buildings/" + buildingId + "/budget-codes", { name: "Lift", reference: "L-01" });
    assert.equal(code.status, 201);
    const codeId = code.json.code.id;
    assert.equal((await alex("GET", "/api/buildings/" + buildingId + "/budget-codes")).json.codes.length, 1);

    await signIn(other, server, {
      kind: "manager", role: "building_manager", name: "Other", email: "other@budget18c.example",
      mobile: "0418000001", password: "Harbour1", confirm: "Harbour1", agree: true
    });
    assert.equal((await other("GET", "/api/buildings/" + buildingId + "/budget-codes")).status, 404);

    assert.equal((await alex("PATCH", "/api/buildings/" + buildingId, { tier1: 500, tier2: 5000, tier3: 50000, q1: 1, q2: 2, q3: 3 })).status, 200);
    const posted = await alex("POST", "/api/jobs", { buildingId, title: "Lift service", area: "Lift", tradeId: "electrical" });
    const jobId = posted.json.job.id;
    assert.equal((await alex("PATCH", "/api/jobs/" + jobId + "/budget-code", { budgetCodeId: codeId })).status, 200);
    await signIn(plumber, server, {
      kind: "contractor", name: "Sam Electric", businessName: "Sam Electric", email: "sam@budget18c.example",
      mobile: "0400111222", password: "Pipes123", confirm: "Pipes123", agree: true
    });
    await plumber("PATCH", "/api/me/work", { trades: ["electrical"], basePostcode: "3000" });
    const quote = await plumber("POST", "/api/jobs/" + jobId + "/quotes", {
      price: 100, scope: ["Service lift"], date: month + "-10", time: "09:00", depositType: "none"
    });
    assert.equal((await alex("POST", "/api/jobs/" + jobId + "/approve", { quoteId: quote.json.quoteId })).status, 200);

    const db = new DatabaseSync(server.config.databasePath);
    db.prepare("UPDATE jobs SET stage = 'released', approved_cents = 10000, closed_at = ? WHERE id = ?").run(month + "-10T00:00:00.000Z", jobId);
    const orgId = db.prepare("SELECT organisation_id FROM jobs WHERE id = ?").get(jobId).organisation_id;
    db.prepare(`INSERT INTO payments (id, job_id, organisation_id, amount_cents, fee_cents, net_cents, status, idempotency_key, provider_ref, holder, created_at, kind, urgent_fee_cents, released_at, refunded_cents)
      VALUES (?, ?, ?, 10000, 1500, 8500, 'succeeded', ?, 'pi_test', 'stripe', ?, 'full', 0, '', 0)`).run(newId(), jobId, orgId, newId(), month + "-11T00:00:00.000Z");
    const pay2 = newId();
    db.prepare(`INSERT INTO payments (id, job_id, organisation_id, amount_cents, fee_cents, net_cents, status, idempotency_key, provider_ref, holder, created_at, kind, urgent_fee_cents, released_at, refunded_cents)
      VALUES (?, ?, ?, 5000, 750, 4250, 'succeeded', ?, 'pi_test2', 'stripe', ?, 'partial', 0, ?, 1000)`).run(pay2, jobId, orgId, newId(), month + "-12T00:00:00.000Z", month + "-12T01:00:00.000Z");

    const jobRow = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId);
    const ledger = await summarizeJobLedger(db, jobRow);
    assert.equal(ledger.approved, 10000);
    assert.equal(ledger.committed, 10000);
    assert.equal(ledger.paid, 5000);
    assert.equal(ledger.refunds, 1000);
    assert.equal(ledger.outstanding, 0);

    const committee = await alex("GET", "/api/buildings/" + buildingId + "/committee-report?month=" + month);
    assert.match(committee.text, /Spend by budget code/);
    assert.match(committee.text, /Lift/);
    assert.match(committee.text, /Committed/);
    assert.match(committee.text, /Refunds/);
    const csv = await alex("GET", "/api/buildings/" + buildingId + "/committee-report.csv?month=" + month);
    assert.match(csv.text, /Lift/);
    assert.match(csv.text, /Committed/);

    await alex("PATCH", "/api/buildings/" + buildingId + "/budget-codes/" + codeId, { archived: true });
    assert.equal((await alex("POST", "/api/buildings/" + buildingId + "/budget-codes", { name: "New only" })).status, 201);
    const reportAfter = await alex("GET", "/api/buildings/" + buildingId + "/committee-report?month=" + month);
    assert.match(reportAfter.text, /Lift.*archived|Lift · L-01 \(archived\)/);
  } finally {
    await server.close();
  }
});