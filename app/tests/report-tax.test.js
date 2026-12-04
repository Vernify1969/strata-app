import test from "node:test";
import assert from "node:assert/strict";
import {
  budgetYearStartForMonth,
  maintenanceBudgetConfigured,
  platformFeeGstNote
} from "../src/report-tax.js";

test("reports explain platform fee GST on or off", () => {
  assert.match(platformFeeGstNote(false), /not charged/);
  assert.match(platformFeeGstNote(true), /tax invoice/);
});

test("maintenance budget needs amount and year start date", () => {
  assert.equal(maintenanceBudgetConfigured({ maintenance_budget_cents: null, budget_year_starts_on: "" }), false);
  assert.equal(maintenanceBudgetConfigured({ maintenance_budget_cents: 10000, budget_year_starts_on: "" }), false);
  assert.equal(maintenanceBudgetConfigured({ maintenance_budget_cents: 10000, budget_year_starts_on: "2025-07-01" }), true);
});

test("budget year start rolls from the month and day the manager chose", () => {
  assert.equal(budgetYearStartForMonth("2020-07-01", "2026-10"), "2026-07-01");
  assert.equal(budgetYearStartForMonth("2020-07-01", "2026-03"), "2025-07-01");
});