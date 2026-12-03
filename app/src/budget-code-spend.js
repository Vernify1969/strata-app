import { money } from "./report-tax.js";

export function workAmountCents(payment) {
  return Math.max(0, Number(payment.amount_cents || 0) - Number(payment.urgent_fee_cents || 0));
}

export async function summarizeJobLedger(db, job) {
  const approved = Number(job.approved_cents || 0);
  const payments = await db.prepare("SELECT amount_cents, urgent_fee_cents, status, released_at, refunded_cents FROM payments WHERE job_id = ?").all(job.id);
  const succeeded = payments.filter(row => row.status === "succeeded");
  const captured = succeeded.reduce((sum, row) => sum + workAmountCents(row), 0);
  const paid = succeeded.filter(row => row.released_at).reduce((sum, row) => sum + workAmountCents(row), 0);
  const committed = Math.max(0, captured - paid);
  const refunds = succeeded.reduce((sum, row) => sum + Number(row.refunded_cents || 0), 0);
  const outstanding = Math.max(0, approved - captured);
  return { approved, committed, paid, outstanding, refunds, captured };
}

function emptyBucket(codeId, name, reference, archived) {
  return { codeId, name, reference, archived, approved: 0, committed: 0, paid: 0, outstanding: 0, refunds: 0 };
}

export async function budgetSpendForBuilding(db, building, range) {
  const codes = await db.prepare(`SELECT id, name, reference, archived_at FROM budget_codes WHERE building_id = ? ORDER BY name`).all(building.id);
  const byId = new Map();
  for (const row of codes) {
    byId.set(row.id, emptyBucket(row.id, row.name, row.reference || "", !!row.archived_at));
  }
  const uncoded = emptyBucket("", "Uncoded", "", false);

  const jobs = await db.prepare(`SELECT * FROM jobs WHERE building_id = ? AND (
    substr(created_at, 1, 10) BETWEEN ? AND ?
    OR (closed_at != '' AND substr(closed_at, 1, 10) BETWEEN ? AND ?)
  )`).all(building.id, range.start, range.end, range.start, range.end);

  const jobRows = [];
  for (const job of jobs) {
    const ledger = await summarizeJobLedger(db, job);
    const codeId = String(job.budget_code_id || "");
    const bucket = codeId && byId.has(codeId) ? byId.get(codeId) : uncoded;
    bucket.approved += ledger.approved;
    bucket.committed += ledger.committed;
    bucket.paid += ledger.paid;
    bucket.outstanding += ledger.outstanding;
    bucket.refunds += ledger.refunds;

    let codeName = uncoded.name;
    let codeRef = "";
    if (codeId && byId.has(codeId)) {
      codeName = byId.get(codeId).name;
      codeRef = byId.get(codeId).reference;
    } else if (codeId) {
      const legacy = await db.prepare("SELECT name, reference FROM budget_codes WHERE id = ?").get(codeId);
      codeName = legacy?.name || "Archived code";
      codeRef = legacy?.reference || "";
    }

    jobRows.push({
      jobId: job.id,
      title: job.title,
      workOrder: job.work_order || "",
      codeId,
      codeName,
      codeRef,
      ...ledger
    });
  }

  const buckets = [...byId.values(), ...(uncoded.approved || uncoded.committed || uncoded.paid || uncoded.outstanding || uncoded.refunds ? [uncoded] : [])];
  return { buckets, jobRows, codes };
}

export function budgetSpendLines(buildingName, monthLabel, pack) {
  const lines = [
    "",
    "Spend by budget code",
    buildingName,
    monthLabel,
    "Amounts come from payment records only. Approved is the agreed job price. Committed is held by Stripe. Paid is released to the contractor."
  ];
  if (!pack.buckets.length) {
    lines.push("No budget codes yet. Managers can add codes on the building.");
    return lines;
  }
  for (const row of pack.buckets) {
    const tag = row.archived ? " (archived)" : "";
    const ref = row.reference ? " · " + row.reference : "";
    lines.push((row.name || "Uncoded") + ref + tag
      + " · Approved " + money(row.approved)
      + " · Committed " + money(row.committed)
      + " · Paid " + money(row.paid)
      + " · Outstanding " + money(row.outstanding)
      + " · Refunds " + money(row.refunds));
  }
  if (pack.jobRows.length) {
    lines.push("", "Jobs in this period");
    for (const job of pack.jobRows) {
      const ref = job.codeRef ? " · " + job.codeRef : "";
      lines.push(job.title + " · " + (job.codeName || "Uncoded") + ref
        + " · Approved " + money(job.approved)
        + " · Paid " + money(job.paid)
        + " · Outstanding " + money(job.outstanding));
    }
  }
  return lines;
}

export function budgetSpendCsvRows(pack) {
  const rows = [["Budget code", "Reference", "Archived", "Approved", "Committed", "Paid", "Outstanding", "Refunds"]];
  for (const row of pack.buckets) {
    rows.push([
      row.name,
      row.reference || "",
      row.archived ? "yes" : "no",
      (row.approved / 100).toFixed(2),
      (row.committed / 100).toFixed(2),
      (row.paid / 100).toFixed(2),
      (row.outstanding / 100).toFixed(2),
      (row.refunds / 100).toFixed(2)
    ]);
  }
  rows.push([]);
  rows.push(["Job", "Work order", "Budget code", "Reference", "Approved", "Committed", "Paid", "Outstanding", "Refunds"]);
  for (const job of pack.jobRows) {
    rows.push([
      job.title,
      job.workOrder,
      job.codeName,
      job.codeRef,
      (job.approved / 100).toFixed(2),
      (job.committed / 100).toFixed(2),
      (job.paid / 100).toFixed(2),
      (job.outstanding / 100).toFixed(2),
      (job.refunds / 100).toFixed(2)
    ]);
  }
  return rows;
}

function inRange(value, range) {
  const day = String(value || "").slice(0, 10);
  return day.length === 10 && day >= range.start && day <= range.end;
}