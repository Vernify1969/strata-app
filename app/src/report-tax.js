import { gstInCents } from "./rules.js";

export function money(cents) {
  return "A$" + (Number(cents || 0) / 100).toFixed(2);
}

export function platformFeeGstNote(gstOnFee) {
  return gstOnFee
    ? "Platform fee GST: 10% is added to the contractor fee. The fee invoice is a tax invoice."
    : "Platform fee GST: not charged. The platform is not registered for GST on the fee yet, so the fee invoice is not a tax invoice.";
}

export function buildingBudgetCents(building) {
  if (!building?.tiers_confirmed) return 0;
  return Number(building.tier3_cents || building.tier2_cents || building.tier1_cents || 0);
}

export function budgetLines(building, spendCents) {
  const budget = buildingBudgetCents(building);
  if (!budget) return ["Building budgets are not confirmed yet, so spend is shown without a budget comparison."];
  const left = budget - spendCents;
  return [
    "Approved spend this month: " + money(spendCents),
    "Annual tier budget (upper band): " + money(budget),
    left >= 0 ? "Remaining against that band: " + money(left) : "Over the upper band by: " + money(-left)
  ];
}

export async function invoiceGstSummary(db, jobs) {
  let withGst = 0;
  let gstCents = 0;
  for (const job of jobs) {
    const invoice = await db.prepare("SELECT amount_cents, gst FROM job_invoices WHERE job_id = ? AND status = 'received' ORDER BY created_at DESC LIMIT 1").get(job.id);
    if (!invoice) continue;
    if (invoice.gst) {
      withGst += 1;
      gstCents += gstInCents(invoice.amount_cents);
    }
  }
  return { withGst, gstCents };
}

export function jobDocumentLinks(jobId) {
  const base = "/api/jobs/" + jobId + "/documents/";
  return {
    quote: base + "quote",
    workOrder: base + "work-order",
    invoice: base + "invoice"
  };
}