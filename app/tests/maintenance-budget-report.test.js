import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { client, lastLink, startApp } from "./helpers.js";
import { maintenanceBudgetLines } from "../src/report-tax.js";

async function signIn(api, server, details) {
  assert.equal((await api("POST", "/api/register", details)).status, 201);
  const { link } = lastLink(server.config.outboxPath);
  await api("GET", link.slice(link.indexOf("/api/")));
  assert.equal((await api("POST", "/api/login", { email: details.email, password: details.password })).status, 200);
}

test("maintenance budget lines are empty by default and fill in when the manager saves them", async () => {
  const server = await startApp();
  const alex = client(server.base);
  try {
    await signIn(alex, server, {
      kind: "manager", role: "building_manager", name: "Alex Nguyen", email: "alex@maint-budget.example",
      mobile: "0418220184", password: "Harbour1", confirm: "Harbour1", agree: true
    });
    const created = await alex("POST", "/api/buildings", {
      name: "Budget Tower", streetNumber: "1", street: "King Street", suburb: "Melbourne", postcode: "3000", ocPlan: "PS 1"
    });
    const buildingId = created.json.building.id;
    assert.equal(created.json.building.annualMaintenanceBudget, null);
    assert.equal(created.json.building.budgetYearStarts, "");
    const db = new DatabaseSync(server.config.databasePath);
    const linesEmpty = await maintenanceBudgetLines(db, { id: buildingId }, "2026-10", 0);
    assert.deepEqual(linesEmpty, ["No budget entered yet", "Spend this month: A$0.00"]);
    const saved = await alex("PATCH", "/api/buildings/" + buildingId, { annualMaintenanceBudget: 12000, budgetYearStarts: "2026-07-01" });
    assert.equal(saved.status, 200);
    const row = await db.prepare("SELECT * FROM buildings WHERE id = ?").get(buildingId);
    const linesFull = await maintenanceBudgetLines(db, row, "2026-10", 5000);
    assert.ok(linesFull.some(line => line.includes("Spend this month: A$50.00")));
    assert.ok(linesFull.some(line => line.includes("Annual maintenance budget: A$12000.00")));
    db.close();
  } finally {
    await server.close();
  }
});