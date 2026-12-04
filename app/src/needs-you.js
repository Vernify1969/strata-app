import { listOverdue } from "./payment-requests.js";
import { countContractorQuoteRequests } from "./contractor-find.js";

const MANAGER = new Set(["building_manager", "oc_manager", "property_manager"]);

function melbourneToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function addDays(iso, days) {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function counter(count, { urgent = false, emphasis = false } = {}) {
  return { count, urgent: !!urgent, emphasis: !!emphasis, quiet: count === 0 };
}

export async function computeNeedsYou(db, user, config = {}, now = new Date()) {
  const today = melbourneToday();
  if (MANAGER.has(user.role)) return await managerCounts(db, user, today, now);
  if (user.role === "contractor") return await contractorCounts(db, user, today, now, config);
  return { role: user.role, today, counters: [] };
}

async function managerCounts(db, user, today, now) {
  const org = user.organisation_id;
  const assignJoin = "JOIN building_assignments ON building_assignments.building_id = jobs.building_id";
  const scoped = "jobs.organisation_id = ? AND building_assignments.user_id = ?";

  const quotesWaiting = Number((await db.prepare(`SELECT COUNT(DISTINCT jobs.id) AS n FROM jobs ${assignJoin}
    WHERE ${scoped} AND jobs.stage = 'open' AND (jobs.awarded_quote_id IS NULL OR jobs.awarded_quote_id = '')
    AND EXISTS (SELECT 1 FROM quotes WHERE quotes.job_id = jobs.id AND quotes.status != 'withdrawn')`)
    .get(org, user.id)).n);

  let jobsOverdue = 0;
  for (const row of await listOverdue(db, now)) {
    const ok = await db.prepare(`SELECT 1 AS ok FROM building_assignments
      JOIN jobs ON jobs.building_id = building_assignments.building_id
      WHERE building_assignments.user_id = ? AND jobs.id = ? AND jobs.organisation_id = ?`).get(user.id, row.jobId, org);
    if (ok) jobsOverdue += 1;
  }

  const urgentReportsRow = await db.prepare(`SELECT
      SUM(CASE WHEN reports.status = 'NEW' THEN 1 ELSE 0 END) AS inbox,
      SUM(CASE WHEN reports.status = 'NEW' AND reports.emergency = 1 THEN 1 ELSE 0 END) AS emergency
    FROM reports
    JOIN building_assignments ON building_assignments.building_id = reports.building_id
    WHERE reports.organisation_id = ? AND building_assignments.user_id = ?`).get(org, user.id);
  const reportsInbox = Number(urgentReportsRow?.inbox || 0);
  const reportsEmergency = Number(urgentReportsRow?.emergency || 0);

  const waitingAttend = Number((await db.prepare(`SELECT COUNT(DISTINCT jobs.id) AS n FROM jobs ${assignJoin}
    JOIN quotes ON quotes.id = jobs.awarded_quote_id
    WHERE ${scoped} AND jobs.contractor_user_id != ''
    AND jobs.stage IN ('approved', 'paid')
    AND quotes.start_date != '' AND quotes.start_date <= ?
    AND (jobs.arrival_status IS NULL OR jobs.arrival_status = '' OR jobs.arrival_status NOT IN ('arrived', 'on_way'))`)
    .get(org, user.id, today)).n);

  const reviewWindow = Number((await db.prepare(`SELECT COUNT(*) AS n FROM jobs ${assignJoin}
    WHERE ${scoped} AND jobs.stage IN ('review0', 'review1')`).get(org, user.id)).n);

  const horizon = addDays(today, 30);
  const contractorDocs = Number((await db.prepare(`SELECT COUNT(DISTINCT jobs.id) AS n FROM jobs ${assignJoin}
    WHERE ${scoped} AND jobs.contractor_user_id != '' AND jobs.stage NOT IN ('open', 'released')
    AND (
      jobs.compliance_review = 1
      OR EXISTS (
        SELECT 1 FROM contractor_documents cd
        WHERE cd.user_id = jobs.contractor_user_id AND cd.owner_check = 'checked'
        AND cd.expiry_on != '' AND cd.expiry_on <= ?
      )
    )`).get(org, user.id, horizon)).n);

  const unreadUpdates = Number((await db.prepare(`SELECT COUNT(*) AS n FROM notifications
    WHERE user_id = ? AND (read_at IS NULL OR read_at = '')`).get(user.id)).n);

  const openDisputes = Number((await db.prepare(`SELECT COUNT(DISTINCT jobs.id) AS n FROM jobs ${assignJoin}
    WHERE ${scoped} AND (
      jobs.arrival_status = 'cannot_get_in'
      OR (jobs.arrival_dispute_at IS NOT NULL AND jobs.arrival_dispute_at != '')
      OR EXISTS (SELECT 1 FROM payments WHERE payments.job_id = jobs.id AND payments.dispute_status = 'open')
    )`).get(org, user.id)).n);

  const maintSoon = addDays(today, 14);
  const plansDue = Number((await db.prepare(`SELECT COUNT(*) AS n FROM maintenance_plans
    JOIN building_assignments ON building_assignments.building_id = maintenance_plans.building_id
    WHERE maintenance_plans.organisation_id = ? AND building_assignments.user_id = ?
    AND maintenance_plans.status = 'active' AND maintenance_plans.next_due_on >= ? AND maintenance_plans.next_due_on <= ?`)
    .get(org, user.id, today, maintSoon)).n);
  const draftsReady = Number((await db.prepare(`SELECT COUNT(*) AS n FROM jobs
    JOIN building_assignments ON building_assignments.building_id = jobs.building_id
    WHERE jobs.organisation_id = ? AND building_assignments.user_id = ?
    AND jobs.stage = 'draft' AND jobs.maintenance_plan_id != ''`)
    .get(org, user.id)).n);
  const plannedMaintenance = plansDue + draftsReady;

  return {
    role: "manager",
    today,
    counters: {
      quotesWaiting: counter(quotesWaiting),
      jobsOverdue: counter(jobsOverdue, { urgent: jobsOverdue > 0 }),
      urgentReports: counter(reportsInbox, { urgent: reportsEmergency > 0, emphasis: reportsEmergency > 0 }),
      waitingAttend: counter(waitingAttend),
      reviewWindow: counter(reviewWindow),
      contractorDocs: counter(contractorDocs, { emphasis: contractorDocs > 0 }),
      unreadUpdates: counter(unreadUpdates),
      openDisputes: counter(openDisputes, { urgent: openDisputes > 0 }),
      plannedMaintenance: counter(plannedMaintenance)
    },
    meta: { reportsEmergency }
  };
}

async function contractorCounts(db, user, today, config) {
  const quoteRequests = await countContractorQuoteRequests(db, user, config, { today });

  const attendToday = Number((await db.prepare(`SELECT COUNT(*) AS n FROM jobs
    JOIN quotes ON quotes.id = jobs.awarded_quote_id
    WHERE jobs.contractor_user_id = ? AND jobs.stage IN ('approved', 'paid')
    AND quotes.start_date = ?
    AND (jobs.arrival_status IS NULL OR jobs.arrival_status = '' OR jobs.arrival_status NOT IN ('arrived'))`)
    .get(user.id, today)).n);

  const needsUpdate = Number((await db.prepare(`SELECT COUNT(*) AS n FROM jobs
    WHERE jobs.contractor_user_id = ? AND jobs.stage IN ('paid', 'onsite', 'fix1', 'fix2')`)
    .get(user.id)).n);

  const unreadMessages = Number((await db.prepare(`SELECT COUNT(*) AS n FROM notifications
    WHERE user_id = ? AND (read_at IS NULL OR read_at = '')`).get(user.id)).n);

  const docHorizon = addDays(today, 30);
  const docsExpiring = Number((await db.prepare(`SELECT COUNT(*) AS n FROM contractor_documents
    WHERE user_id = ? AND owner_check = 'checked' AND expiry_on != '' AND expiry_on <= ?`)
    .get(user.id, docHorizon)).n);

  return {
    role: "contractor",
    today,
    counters: {
      quoteRequests: counter(quoteRequests),
      attendToday: counter(attendToday, { emphasis: attendToday > 0 }),
      needsUpdate: counter(needsUpdate),
      unreadMessages: counter(unreadMessages),
      docsExpiring: counter(docsExpiring, { emphasis: docsExpiring > 0 })
    }
  };
}

export function registerNeedsYouRoutes(app, { db, config = {}, sendError, requireUser }) {
  app.get("/api/needs-you", requireUser, async (req, res) => {
    if (!MANAGER.has(req.user.role) && req.user.role !== "contractor") {
      return sendError(res, 403, "This dashboard is for managers and contractors.");
    }
    res.json(await computeNeedsYou(db, req.user, config));
  });
}