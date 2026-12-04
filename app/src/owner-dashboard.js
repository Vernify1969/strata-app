import { audit } from "./db.js";
import { contractorVerification } from "./documents.js";
import { platformAiStatus } from "./chloe-governance.js";
import { moneySettings } from "./payments.js";

function parseRange(query) {
  const from = String(query.from || "").slice(0, 10);
  const to = String(query.to || "").slice(0, 10);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const end = /^\d{4}-\d{2}-\d{2}$/.test(to) ? to : today;
  let start = from;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) {
    const d = new Date(end + "T12:00:00Z");
    d.setUTCMonth(d.getUTCMonth() - 1);
    start = d.toISOString().slice(0, 10);
  }
  if (start > end) return { error: "The start date must be before the end date." };
  return { start, end };
}

async function verifiedContractorCount(db, config) {
  const rows = await db.prepare("SELECT id FROM users WHERE role = 'contractor'").all();
  let count = 0;
  for (const row of rows) {
    const status = await contractorVerification(db, row.id, config);
    if (status.verified) count += 1;
  }
  return count;
}

export async function ownerDashboardMetrics(db, config, range) {
  const params = [range.start, range.end];
  const organisationsRegistered = (await db.prepare("SELECT COUNT(*) AS n FROM organisations").get()).n;
  const organisationsActive = (await db.prepare(
    `SELECT COUNT(DISTINCT organisation_id) AS n FROM jobs WHERE substr(created_at, 1, 10) BETWEEN ? AND ?`
  ).get(...params)).n;
  const buildingsCommon = (await db.prepare("SELECT COUNT(*) AS n FROM buildings WHERE archived = 0 AND world = 'common'").get()).n;
  const buildingsPrivate = (await db.prepare("SELECT COUNT(*) AS n FROM buildings WHERE archived = 0 AND world = 'private'").get()).n;
  const verifiedContractors = await verifiedContractorCount(db, config);
  const activeJobs = (await db.prepare(
    `SELECT COUNT(*) AS n FROM jobs WHERE stage IN ('approved','paid','onsite','review0','review1','fix1','fix2')`
  ).get()).n;
  const openJobs = (await db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE stage = 'open'").get()).n;
  const completedJobs = (await db.prepare(
    `SELECT COUNT(*) AS n FROM jobs WHERE stage IN ('accepted', 'released') AND substr(closed_at, 1, 10) BETWEEN ? AND ?`
  ).get(...params)).n;
  const txn = await db.prepare(
    `SELECT COALESCE(SUM(amount_cents - urgent_fee_cents), 0) AS jobValue,
            COALESCE(SUM(amount_cents), 0) AS gross,
            COALESCE(SUM(fee_cents), 0) AS fees,
            COALESCE(SUM(net_cents), 0) AS contractorNet
     FROM payments WHERE status = 'succeeded' AND substr(created_at, 1, 10) BETWEEN ? AND ?`
  ).get(...params);
  const outstandingContractorCents = (await db.prepare(
    "SELECT COALESCE(SUM(net_cents), 0) AS n FROM payments WHERE status = 'succeeded' AND released_at = ''"
  ).get()).n;
  const failedPayments = (await db.prepare(
    `SELECT COUNT(*) AS n FROM payments WHERE status = 'failed' AND substr(created_at, 1, 10) BETWEEN ? AND ?`
  ).get(...params)).n;
  const refundsCents = (await db.prepare(
    `SELECT COALESCE(SUM(refunded_cents), 0) AS n FROM payments WHERE substr(created_at, 1, 10) BETWEEN ? AND ?`
  ).get(...params)).n;
  const openDisputes = (await db.prepare("SELECT COUNT(*) AS n FROM payments WHERE dispute_status = 'open'").get()).n;
  const documentsPendingReview = (await db.prepare(`SELECT COUNT(*) AS n FROM contractor_documents WHERE owner_check = ''`).get()).n;
  const documentsExpiring = (await db.prepare(
    `SELECT COUNT(*) AS n FROM contractor_documents WHERE expiry_on != '' AND expiry_on <= date('now', '+30 day')`
  ).get()).n;
  const supportOpen = (await db.prepare("SELECT COUNT(*) AS n FROM support_enquiries WHERE status = 'open'").get()).n;
  const emailFailures = (await db.prepare(
    `SELECT COUNT(*) AS n FROM support_enquiries WHERE (owner_email_status = 'failed' OR ack_email_status = 'failed') AND substr(created_at, 1, 10) BETWEEN ? AND ?`
  ).get(...params)).n;
  let mailFailures = { n: 0 };
  try {
    mailFailures = await db.prepare(
      `SELECT COUNT(*) AS n FROM mail_log WHERE status != 'sent' AND substr(created_at, 1, 10) BETWEEN ? AND ?`
    ).get(...params);
  } catch {
    mailFailures = { n: 0 };
  }

  const aiSettings = await moneySettings(db, config);
  const platformAi = await platformAiStatus(db, aiSettings);

  return {
    range,
    platformAi,
    organisationsRegistered,
    organisationsActive,
    buildingsCommon,
    buildingsPrivate,
    verifiedContractors,
    openJobs,
    activeJobs,
    completedJobs,
    transactionValueCents: txn.jobValue,
    grossPaymentsCents: txn.gross,
    platformFeeRevenueCents: txn.fees,
    contractorNetCents: txn.contractorNet,
    outstandingContractorCents,
    failedPayments,
    refundsCents,
    openDisputes,
    documentsPendingReview,
    documentsExpiring,
    supportOpen,
    notificationFailures: Number(emailFailures.n) + Number(mailFailures?.n || 0)
  };
}

function csvEscape(value) {
  const text = String(value ?? "");
  if (/[",\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function registerOwnerDashboardRoutes(app, { db, config, sendError, requireUser }) {
  app.get("/api/owner/dashboard", requireUser, async (req, res) => {
    if (req.user.role !== "platform_owner") return sendError(res, 403, "Only the platform owner can open the dashboard.");
    const range = parseRange(req.query || {});
    if (range.error) return sendError(res, 400, range.error);
    const metrics = await ownerDashboardMetrics(db, config, range);
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "owner.dashboard_viewed", subjectType: "owner", subjectId: req.user.id, detail: range });
    res.json(metrics);
  });

  app.get("/api/owner/dashboard.csv", requireUser, async (req, res) => {
    if (req.user.role !== "platform_owner") return sendError(res, 403, "Only the platform owner can export the dashboard.");
    const range = parseRange(req.query || {});
    if (range.error) return sendError(res, 400, range.error);
    const m = await ownerDashboardMetrics(db, config, range);
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "owner.dashboard_exported", subjectType: "owner", subjectId: req.user.id, detail: range });
    const rows = [
      ["Metric", "Value"],
      ["From", range.start],
      ["To", range.end],
      ["Organisations registered", m.organisationsRegistered],
      ["Organisations active in range", m.organisationsActive],
      ["Common buildings", m.buildingsCommon],
      ["Private properties", m.buildingsPrivate],
      ["Verified contractors", m.verifiedContractors],
      ["Open jobs", m.openJobs],
      ["Active jobs", m.activeJobs],
      ["Completed jobs in range", m.completedJobs],
      ["Transaction value cents", m.transactionValueCents],
      ["Gross payments cents", m.grossPaymentsCents],
      ["Platform fee revenue cents", m.platformFeeRevenueCents],
      ["Outstanding contractor payments cents", m.outstandingContractorCents],
      ["Failed payments in range", m.failedPayments],
      ["Refunds cents in range", m.refundsCents],
      ["Open disputes", m.openDisputes],
      ["Documents waiting for approval", m.documentsPendingReview],
      ["Documents expiring within 30 days", m.documentsExpiring],
      ["Open support enquiries", m.supportOpen],
      ["Notification or email failures in range", m.notificationFailures],
      ["Platform AI spent cents this month", m.platformAi.spentCents],
      ["Platform AI cap cents this month", m.platformAi.capCents],
      ["Platform AI remaining cents", m.platformAi.remainingCents],
      ["Chloe paused at platform cap", m.platformAi.paused ? "yes" : "no"]
    ];
    const body = rows.map(row => row.map(csvEscape).join(",")).join("\n");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="owner-dashboard.csv"');
    res.send(body + "\n");
  });
}