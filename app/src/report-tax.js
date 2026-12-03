import { gstInCents } from "./rules.js";
import { CHALLENGE_STAGES, fixRoundLabel } from "./challenge-evidence.js";

export function money(cents) {
  return "A$" + (Number(cents || 0) / 100).toFixed(2);
}

export function platformFeeGstNote(gstOnFee) {
  return gstOnFee
    ? "Platform fee GST: 10% is added to the contractor fee. The fee invoice is a tax invoice."
    : "Platform fee GST: not charged. The platform is not registered for GST on the fee yet, so the fee invoice is not a tax invoice.";
}

export function monthEndDay(monthValue) {
  const [year, month] = String(monthValue || "").split("-").map(Number);
  if (!year || !month) return "";
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

export function budgetYearStartForMonth(budgetYearStartsOn, monthValue) {
  const anchor = String(budgetYearStartsOn || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(anchor)) return "";
  const startMonth = Number(anchor.slice(5, 7));
  const startDay = anchor.slice(8, 10);
  const [year, month] = String(monthValue || "").split("-").map(Number);
  const startYear = month < startMonth ? year - 1 : year;
  return `${startYear}-${String(startMonth).padStart(2, "0")}-${startDay}`;
}

export async function sumApprovedSpend(db, buildingId, fromDay, toDay) {
  if (!fromDay || !toDay) return 0;
  const row = await db.prepare(`SELECT COALESCE(SUM(approved_cents), 0) AS total FROM jobs
    WHERE building_id = ? AND closed_at != '' AND substr(closed_at, 1, 10) BETWEEN ? AND ?`).get(buildingId, fromDay, toDay);
  return Number(row?.total || 0);
}

export function maintenanceBudgetConfigured(building) {
  const cents = building?.maintenance_budget_cents;
  const starts = String(building?.budget_year_starts_on || "").slice(0, 10);
  return cents != null && cents > 0 && /^\d{4}-\d{2}-\d{2}$/.test(starts);
}

export async function maintenanceBudgetLines(db, building, reportMonth, monthSpendCents) {
  if (!maintenanceBudgetConfigured(building)) {
    return ["No budget entered yet", "Spend this month: " + money(monthSpendCents)];
  }
  const budgetCents = Number(building.maintenance_budget_cents);
  const yearStart = budgetYearStartForMonth(building.budget_year_starts_on, reportMonth);
  const yearEnd = monthEndDay(reportMonth);
  const yearSpend = await sumApprovedSpend(db, building.id, yearStart, yearEnd);
  const left = budgetCents - yearSpend;
  return [
    "Spend this month: " + money(monthSpendCents),
    "Spend so far this budget year: " + money(yearSpend),
    "Annual maintenance budget: " + money(budgetCents),
    left >= 0 ? "Budget left this year: " + money(left) : "Over budget this year by: " + money(-left)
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

export async function fixRequestReportLines(db, job, baseUrl = "") {
  let challenges = [];
  try {
    challenges = JSON.parse(job.challenges || "[]");
  } catch {
    challenges = [];
  }
  if (!Array.isArray(challenges)) challenges = [];
  const lines = [
    "Fix and re-clean requests",
    "Each hand-in starts a 72-hour review window. A challenge must include manager photos of what is wrong."
  ];
  if (!challenges.length) {
    lines.push("No fix requests were made.");
    return lines;
  }
  for (let index = 0; index < challenges.length; index++) {
    const round = challenges[index];
    lines.push(fixRoundLabel(index) + ": " + (round.items || []).join(", "));
    if (round.note) lines.push("Manager note: " + round.note);
    if (round.at) lines.push("Requested at: " + String(round.at).slice(0, 19).replace("T", " "));
    let photoIds = Array.isArray(round.photoIds) ? round.photoIds : [];
    if (!photoIds.length) {
      const stage = CHALLENGE_STAGES[index] || "";
      if (stage) {
        photoIds = (await db.prepare("SELECT id FROM job_evidence WHERE job_id = ? AND stage = ? AND kind = 'photo' ORDER BY created_at").all(job.id, stage)).map(row => row.id);
      }
    }
    if (!photoIds.length) lines.push("Manager photos: none recorded");
    else {
      lines.push("Manager photos of what is wrong: " + photoIds.length);
      for (const id of photoIds) {
        lines.push("Photo: " + (baseUrl || "") + "/api/jobs/" + job.id + "/evidence/" + id);
      }
    }
  }
  return lines;
}

export function jobDocumentLinks(jobId) {
  const base = "/api/jobs/" + jobId + "/documents/";
  return {
    quote: base + "quote",
    workOrder: base + "work-order",
    invoice: base + "invoice"
  };
}