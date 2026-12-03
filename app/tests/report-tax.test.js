import test from "node:test";
import assert from "node:assert/strict";
import { budgetLines, platformFeeGstNote } from "../src/report-tax.js";

test("reports explain platform fee GST on or off", () => {
  assert.match(platformFeeGstNote(false), /not charged/);
  assert.match(platformFeeGstNote(true), /tax invoice/);
});

test("committee budget lines compare spend to the tier band", () => {
  const building = { tiers_confirmed: 1, tier3_cents: 3000000, tier2_cents: 499900, tier1_cents: 99900 };
  const lines = budgetLines(building, 18000);
  assert.ok(lines.some(line => line.includes("Approved spend")));
  assert.ok(lines.some(line => line.includes("30000.00")));
  assert.ok(lines.some(line => line.includes("Remaining")));
});