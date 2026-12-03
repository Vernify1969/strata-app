import { audit } from "./db.js";
import { newId } from "./ids.js";
import { withTransaction } from "./db-safety.js";
import { melbourneDay } from "./maintenance.js";
import { deliverNotice } from "./notify.js";
import { applyTemplate } from "./mail.js";
import { moneySettings } from "./payments.js";
import { clampJobInsuranceMillions } from "./job-insurance.js";
import { minCoverMillions } from "./documents.js";
import { APP_NAME } from "./branding.js";

const MANAGER = new Set(["building_manager", "oc_manager", "property_manager"]);
const INTERVALS = new Set(["monthly", "quarterly", "six_monthly", "yearly", "custom"]);

export function addDaysIso(iso, days) {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function addIntervalIso(iso, kind, customDays) {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (kind === "monthly") date.setUTCMonth(date.getUTCMonth() + 1);
  else if (kind === "quarterly") date.setUTCMonth(date.getUTCMonth() + 3);
  else if (kind === "six_monthly") date.setUTCMonth(date.getUTCMonth() + 6);
  else if (kind === "yearly") date.setUTCFullYear(date.getUTCFullYear() + 1);
  else if (kind === "custom") date.setUTCDate(date.getUTCDate() + Math.max(1, Number(customDays) || 30));
  else date.setUTCMonth(date.getUTCMonth() + 1);
  return date.toISOString().slice(0, 10);
}

function publicPlan(row, buildingName = "") {
  return {
    id: row.id,
    buildingId: row.building_id,
    buildingName,
    title: row.title,
    tradeId: row.trade_id,
    locationId: row.location_id || "",
    assetId: row.asset_id || "",
    intervalKind: row.interval_kind,
    intervalDays: row.interval_days || 0,
    firstDueOn: row.first_due_on,
    nextDueOn: row.next_due_on,
    prepareDays: row.prepare_days,
    notes: row.notes || "",
    status: row.status,
    pausedAt: row.paused_at || "",
    archivedAt: row.archived_at || "",
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function managedBuilding(db, user, id) {
  if (!MANAGER.has(user.role)) return null;
  return await db.prepare(`SELECT buildings.* FROM buildings
    JOIN building_assignments ON building_assignments.building_id = buildings.id
    WHERE buildings.id = ? AND buildings.organisation_id = ? AND building_assignments.user_id = ? AND buildings.archived = 0`).get(id, user.organisation_id, user.id);
}

async function visiblePlan(db, user, id) {
  return await db.prepare(`SELECT maintenance_plans.* FROM maintenance_plans
    JOIN building_assignments ON building_assignments.building_id = maintenance_plans.building_id
    WHERE maintenance_plans.id = ? AND maintenance_plans.organisation_id = ? AND building_assignments.user_id = ?`).get(id, user.organisation_id, user.id);
}

async function notifyDraft(db, mail, config, manager, plan, run, jobId) {
  if (!manager?.id) return;
  const subject = "Draft quote request ready: " + plan.title;
  const text = `A draft quote request was prepared for "${plan.title}" (due ${run.due_on}). Nothing has been posted, approved or paid. Open the draft in ${APP_NAME}, check it, and post when you are ready.`;
  const note = await applyTemplate(db, "maintenance-draft", subject, text, { title: plan.title, due: run.due_on, jobId });
  await deliverNotice(db, mail, config, {
    userId: manager.id,
    email: manager.email,
    event: "maintenance",
    subject: note.subject,
    text: note.text
  });
}

async function createDraftForRun(db, config, plan, run) {
  const manager = await db.prepare("SELECT * FROM users WHERE id = ?").get(plan.created_by);
  const building = await db.prepare("SELECT * FROM buildings WHERE id = ?").get(plan.building_id);
  if (!building || !manager) throw new Error("PLAN_CONTEXT");
  const settings = await moneySettings(db, config);
  const platform = minCoverMillions(settings);
  const insurance = clampJobInsuranceMillions(platform, building, platform);
  const id = newId();
  const now = new Date().toISOString();
  const payload = {
    safety: ["no", "no", "no", "no", "no", "no", "no"],
    photos: 0,
    reference: "",
    approver: manager.name || "",
    date: run.due_on,
    phone: manager.mobile || "",
    insurance,
    plannedMaintenance: true
  };
  const area = plan.notes ? plan.notes.slice(0, 80) : "Planned maintenance";
  const instructions = (plan.notes || "").trim() || "Planned maintenance. Check the details and post when you are ready to request quotes.";
  await db.prepare(`INSERT INTO jobs (id, organisation_id, building_id, created_by, title, area, trade_id, instructions, urgency, quote_deadline, owner_approval, payload, location_id, asset_id, stage, maintenance_plan_id, maintenance_run_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'standard', '', 0, ?, ?, ?, 'draft', ?, ?, ?)`).run(
    id, plan.organisation_id, plan.building_id, manager.id, plan.title, area,
    plan.trade_id, instructions.slice(0, 500), JSON.stringify(payload),
    plan.location_id || "", plan.asset_id || "", plan.id, run.id, now
  );
  await db.prepare("INSERT INTO job_events (job_id, at, actor_name, body) VALUES (?, ?, ?, ?)").run(
    id, now, APP_NAME, "Draft quote request prepared from planned maintenance (due " + run.due_on + "). It has not been posted."
  );
  return { jobId: id, manager };
}

export async function processMaintenancePlans(db, mail, config, now = new Date()) {
  const today = melbourneDay(now);
  let drafts = 0;
  let failed = 0;
  let retried = 0;
  const plans = await db.prepare(`SELECT * FROM maintenance_plans WHERE status = 'active' AND next_due_on != '' AND next_due_on >= ? ORDER BY next_due_on`).all("1970-01-01");
  for (const plan of plans) {
    const prepareOn = addDaysIso(plan.next_due_on, -Math.max(0, Number(plan.prepare_days) || 14));
    if (prepareOn > today) continue;
    let run = await db.prepare("SELECT * FROM maintenance_plan_runs WHERE plan_id = ? AND due_on = ?").get(plan.id, plan.next_due_on);
    if (!run) {
      const id = newId();
      const createdAt = now.toISOString();
      await db.prepare(`INSERT INTO maintenance_plan_runs (id, plan_id, organisation_id, due_on, prepare_on, status, created_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?)`).run(id, plan.id, plan.organisation_id, plan.next_due_on, prepareOn, createdAt);
      run = await db.prepare("SELECT * FROM maintenance_plan_runs WHERE id = ?").get(id);
    }
    if (run.draft_job_id) continue;
    if (run.status === "failed" && run.retry_count >= 5) continue;
    try {
      const { jobId, manager } = await withTransaction(db, async () => {
        const result = await createDraftForRun(db, config, plan, run);
        await db.prepare(`UPDATE maintenance_plan_runs SET draft_job_id = ?, status = 'draft_ready', last_error = '', notified_at = ? WHERE id = ?`)
          .run(result.jobId, now.toISOString(), run.id);
        const nextDue = addIntervalIso(plan.next_due_on, plan.interval_kind, plan.interval_days);
        await db.prepare("UPDATE maintenance_plans SET next_due_on = ?, updated_at = ? WHERE id = ?").run(nextDue, now.toISOString(), plan.id);
        await audit(db, { actorId: result.manager.id, organisationId: plan.organisation_id, action: "maintenance.draft", subjectType: "job", subjectId: result.jobId, detail: { planId: plan.id, dueOn: run.due_on } });
        return result;
      });
      drafts += 1;
      try {
        if (!run.notified_at) await notifyDraft(db, mail, config, manager, plan, run, jobId);
        await db.prepare("UPDATE maintenance_plan_runs SET notified_at = ? WHERE id = ? AND notified_at = ''").run(now.toISOString(), run.id);
      } catch {
        // notification failure must not undo the draft
      }
    } catch (err) {
      failed += 1;
      if (run.status === "failed") retried += 1;
      await db.prepare(`UPDATE maintenance_plan_runs SET status = 'failed', last_error = ?, retry_count = retry_count + 1 WHERE id = ?`)
        .run(String(err.message || "draft_failed").slice(0, 200), run.id);
    }
  }
  return { today, drafts, failed, retried };
}

function monthBounds(year, month) {
  const start = `${year}-${String(month + 1).padStart(2, "0")}-01`;
  const days = new Date(year, month + 1, 0).getDate();
  const end = `${year}-${String(month + 1).padStart(2, "0")}-${String(days).padStart(2, "0")}`;
  return { start, end };
}

export async function calendarFeed(db, user, year, month) {
  const { start, end } = monthBounds(year, month);
  const holidays = (await db.prepare("SELECT day, name, note FROM public_holidays WHERE region_id = 'AU-VIC' AND day >= ? AND day <= ? ORDER BY day").all(start, end))
    .map(row => ({ kind: "holiday", date: row.day, title: row.name, note: row.note || "" }));
  if (!MANAGER.has(user.role)) return { holidays, planned: [], overdue: [], booked: [], drafts: [] };

  const planned = (await db.prepare(`SELECT maintenance_plans.title, maintenance_plans.id AS planId, maintenance_plan_runs.due_on AS date, buildings.name AS buildingName
    FROM maintenance_plan_runs
    JOIN maintenance_plans ON maintenance_plans.id = maintenance_plan_runs.plan_id
    JOIN building_assignments ON building_assignments.building_id = maintenance_plans.building_id
    JOIN buildings ON buildings.id = maintenance_plans.building_id
    WHERE maintenance_plans.organisation_id = ? AND building_assignments.user_id = ?
    AND maintenance_plans.status = 'active' AND maintenance_plan_runs.due_on >= ? AND maintenance_plan_runs.due_on <= ?`)
    .all(user.organisation_id, user.id, start, end))
    .map(row => ({ kind: "planned", date: row.date, title: row.title, buildingName: row.buildingName, planId: row.planId }));

  const today = melbourneDay();
  const overdue = (await db.prepare(`SELECT maintenance_plans.title, maintenance_plans.id AS planId, maintenance_plan_runs.due_on AS date, buildings.name AS buildingName, maintenance_plan_runs.draft_job_id AS draftJobId
    FROM maintenance_plan_runs
    JOIN maintenance_plans ON maintenance_plans.id = maintenance_plan_runs.plan_id
    JOIN building_assignments ON building_assignments.building_id = maintenance_plans.building_id
    JOIN buildings ON buildings.id = maintenance_plans.building_id
    WHERE maintenance_plans.organisation_id = ? AND building_assignments.user_id = ?
    AND maintenance_plan_runs.due_on < ? AND maintenance_plan_runs.status IN ('pending', 'draft_ready', 'failed')
    AND maintenance_plan_runs.due_on >= ? AND maintenance_plan_runs.due_on <= ?`)
    .all(user.organisation_id, user.id, today, start, end))
    .map(row => ({ kind: "overdue", date: row.date, title: row.title, buildingName: row.buildingName, planId: row.planId, draftJobId: row.draftJobId }));

  const booked = (await db.prepare(`SELECT jobs.id, jobs.title, jobs.stage, quotes.start_date AS date, buildings.name AS buildingName FROM jobs
    JOIN building_assignments ON building_assignments.building_id = jobs.building_id
    JOIN buildings ON buildings.id = jobs.building_id
  LEFT JOIN quotes ON quotes.id = jobs.awarded_quote_id
    WHERE jobs.organisation_id = ? AND building_assignments.user_id = ?
    AND quotes.start_date >= ? AND quotes.start_date <= ?
    AND jobs.stage IN ('approved','paid','onsite','fix1','fix2','review0','review1','released')`)
    .all(user.organisation_id, user.id, start, end))
    .map(row => ({ kind: "booked", date: row.date, title: row.title, buildingName: row.buildingName, jobId: row.id }));

  const drafts = (await db.prepare(`SELECT jobs.id, jobs.title, maintenance_plan_runs.due_on AS date, buildings.name AS buildingName FROM jobs
    JOIN building_assignments ON building_assignments.building_id = jobs.building_id
    JOIN buildings ON buildings.id = jobs.building_id
    JOIN maintenance_plan_runs ON maintenance_plan_runs.draft_job_id = jobs.id
    WHERE jobs.organisation_id = ? AND building_assignments.user_id = ?
    AND jobs.stage = 'draft' AND maintenance_plan_runs.due_on >= ? AND maintenance_plan_runs.due_on <= ?`)
    .all(user.organisation_id, user.id, start, end))
    .map(row => ({ kind: "draft", date: row.date, title: row.title, buildingName: row.buildingName, jobId: row.id }));

  return { holidays, planned, overdue, booked, drafts };
}

export function registerMaintenancePlanRoutes(app, { db, config, mail, sendError, requireUser, requireJson }) {
  app.get("/api/me/calendar", requireUser, async (req, res) => {
    const year = Number(req.query.year);
    const month = Number(req.query.month);
    if (!Number.isInteger(year) || year < 2020 || year > 2100) return sendError(res, 400, "Choose a calendar year.");
    if (!Number.isInteger(month) || month < 0 || month > 11) return sendError(res, 400, "Choose a calendar month.");
    res.json(await calendarFeed(db, req.user, year, month));
  });

  app.get("/api/buildings/:id/maintenance-plans", requireUser, async (req, res) => {
    const building = await managedBuilding(db, req.user, req.params.id);
    if (!building) return sendError(res, 404, "That building is not on your account.");
    const rows = await db.prepare(`SELECT maintenance_plans.* FROM maintenance_plans
      WHERE building_id = ? AND organisation_id = ? ORDER BY status, next_due_on`).all(building.id, req.user.organisation_id);
    res.json({ plans: rows.map(row => publicPlan(row, building.name)) });
  });

  app.post("/api/buildings/:id/maintenance-plans", requireJson, requireUser, async (req, res) => {
    const building = await managedBuilding(db, req.user, req.params.id);
    if (!building) return sendError(res, 404, "That building is not on your account.");
    const title = String(req.body?.title || "").trim();
    if (title.length < 2) return sendError(res, 400, "Add a title for the plan.");
    const intervalKind = INTERVALS.has(req.body?.intervalKind) ? req.body.intervalKind : "";
    if (!intervalKind) return sendError(res, 400, "Choose how often this repeats.");
    const firstDueOn = String(req.body?.firstDueOn || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(firstDueOn)) return sendError(res, 400, "Choose the first due date.");
    const prepareDays = Math.min(90, Math.max(0, Number(req.body?.prepareDays ?? 14)));
    const id = newId();
    const now = new Date().toISOString();
    await db.prepare(`INSERT INTO maintenance_plans (id, building_id, organisation_id, created_by, title, trade_id, location_id, asset_id,
      interval_kind, interval_days, first_due_on, next_due_on, prepare_days, notes, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`).run(
      id, building.id, req.user.organisation_id, req.user.id, title,
      String(req.body?.tradeId || "other").slice(0, 40),
      String(req.body?.locationId || "").trim(),
      String(req.body?.assetId || "").trim(),
      intervalKind, Math.max(1, Number(req.body?.intervalDays) || 0),
      firstDueOn, firstDueOn, prepareDays,
      String(req.body?.notes || "").slice(0, 2000), now, now
    );
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "maintenance.plan.created", subjectType: "plan", subjectId: id, detail: { buildingId: building.id } });
    const row = await db.prepare("SELECT * FROM maintenance_plans WHERE id = ?").get(id);
    res.status(201).json({ plan: publicPlan(row, building.name) });
  });

  app.patch("/api/maintenance-plans/:id", requireJson, requireUser, async (req, res) => {
    const plan = await visiblePlan(db, req.user, req.params.id);
    if (!plan) return sendError(res, 404, "That plan is not on your account.");
    const updates = {};
    if (req.body?.title != null) updates.title = String(req.body.title).trim();
    if (req.body?.tradeId != null) updates.trade_id = String(req.body.tradeId).slice(0, 40);
    if (req.body?.locationId != null) updates.location_id = String(req.body.locationId).trim();
    if (req.body?.assetId != null) updates.asset_id = String(req.body.assetId).trim();
    if (req.body?.notes != null) updates.notes = String(req.body.notes).slice(0, 2000);
    if (req.body?.prepareDays != null) updates.prepare_days = Math.min(90, Math.max(0, Number(req.body.prepareDays)));
    if (req.body?.intervalKind != null && INTERVALS.has(req.body.intervalKind)) updates.interval_kind = req.body.intervalKind;
    if (req.body?.intervalDays != null) updates.interval_days = Math.max(1, Number(req.body.intervalDays) || 0);
    if (req.body?.nextDueOn != null) {
      const iso = String(req.body.nextDueOn).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return sendError(res, 400, "Choose a valid due date.");
      updates.next_due_on = iso;
    }
    if (req.body?.status === "paused") {
      updates.status = "paused";
      updates.paused_at = plan.paused_at || new Date().toISOString();
    }
    if (req.body?.status === "active") {
      updates.status = "active";
      updates.paused_at = "";
      updates.archived_at = "";
    }
    if (req.body?.status === "archived") {
      updates.status = "archived";
      updates.archived_at = new Date().toISOString();
    }
    if (updates.title !== undefined && updates.title.length < 2) return sendError(res, 400, "Add a title for the plan.");
    const keys = Object.keys(updates);
    if (!keys.length) return res.json({ plan: publicPlan(plan) });
    updates.updated_at = new Date().toISOString();
    await db.prepare(`UPDATE maintenance_plans SET ${keys.map(k => `${k} = ?`).join(", ")} WHERE id = ?`)
      .run(...keys.map(k => updates[k]), plan.id);
    const row = await db.prepare("SELECT * FROM maintenance_plans WHERE id = ?").get(plan.id);
    const building = await db.prepare("SELECT name FROM buildings WHERE id = ?").get(row.building_id);
    res.json({ plan: publicPlan(row, building?.name || "") });
  });

  app.get("/api/maintenance-plans/:id/runs", requireUser, async (req, res) => {
    const plan = await visiblePlan(db, req.user, req.params.id);
    if (!plan) return sendError(res, 404, "That plan is not on your account.");
    const runs = await db.prepare("SELECT * FROM maintenance_plan_runs WHERE plan_id = ? ORDER BY due_on DESC LIMIT 60").all(plan.id);
    res.json({
      runs: runs.map(run => ({
        id: run.id,
        dueOn: run.due_on,
        prepareOn: run.prepare_on,
        draftJobId: run.draft_job_id || "",
        status: run.status,
        notifiedAt: run.notified_at || "",
        lastError: run.last_error || ""
      }))
    });
  });
}