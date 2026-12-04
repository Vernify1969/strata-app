import { audit } from "./db.js";
import { buildPdf } from "./pdf-export.js";
import { approvalLinesForJobReport } from "./property-approvals.js";
import { newId } from "./ids.js";
import { moneySettings } from "./payments.js";
import { APP_NAME } from "./branding.js";
import { fixRequestReportLines, invoiceGstSummary, jobDocumentLinks, maintenanceBudgetLines, money, platformFeeGstNote } from "./report-tax.js";
import { budgetSpendCsvRows, budgetSpendForBuilding, budgetSpendLines } from "./budget-code-spend.js";

const MANAGER = new Set(["building_manager", "oc_manager", "property_manager"]);
const KINDS = ["weekly", "fortnightly", "monthly", "quarterly"];

export function registerReportPackRoutes(app, { db, config, mail, sendError, requireUser, requireJson }) {
  app.get("/api/me/report-schedule", requireUser, (req, res) => {
    if (!MANAGER.has(req.user.role)) return sendError(res, 403, "Only a manager sets a report schedule.");
    res.json({ schedule: req.user.report_schedule || "off" });
  });

  app.patch("/api/me/report-schedule", requireJson, requireUser, async (req, res) => {
    if (!MANAGER.has(req.user.role)) return sendError(res, 403, "Only a manager sets a report schedule.");
    const schedule = ["off", "weekly", "fortnightly", "monthly"].includes(req.body?.schedule) ? req.body.schedule : "";
    if (!schedule) return sendError(res, 400, "Choose off, weekly, fortnightly or monthly.");
    await db.prepare("UPDATE users SET report_schedule = ? WHERE id = ?").run(schedule, req.user.id);
    res.json({ schedule });
  });

  app.get("/api/reports/due", requireUser, async (req, res) => {
    if (!MANAGER.has(req.user.role)) return res.json({ committee: [], statements: [], month: "" });
    const month = previousMonth(melbourneDay());
    const committee = [];
    const statements = [];
    for (const building of await assignedBuildings(db, req.user)) {
      const sent = await submitted(db, building.id, building.world === "private" ? "statement" : "committee", month);
      if (sent) continue;
      const item = { buildingId: building.id, name: building.name, month };
      if (building.world === "private") {
        if (building.owner_email) statements.push(item);
      } else committee.push(item);
    }
    res.json({ committee, statements, month });
  });

  app.get("/api/reports/submitted", requireUser, async (req, res) => {
    if (!MANAGER.has(req.user.role)) return sendError(res, 403, "Only a manager can open reports.");
    const rows = await db.prepare(`SELECT id, building_id, kind, period, sent_to, sent_by, created_at
      FROM submitted_reports WHERE organisation_id = ? ORDER BY created_at DESC LIMIT 40`).all(req.user.organisation_id);
    res.json({
      reports: rows.map(row => ({
        id: row.id, buildingId: row.building_id, kind: row.kind, period: row.period,
        sentTo: row.sent_to, sentBy: row.sent_by, createdAt: row.created_at
      }))
    });
  });

  app.get("/api/reports/summary", requireUser, async (req, res) => sendPack(res, await summaryFor(db, req.user, req.query, config), false));
  app.get("/api/reports/summary.pdf", requireUser, async (req, res) => sendPack(res, await summaryFor(db, req.user, req.query, config), true));
  app.get("/api/reports/summary.csv", requireUser, async (req, res) => {
    const pack = await summaryFor(db, req.user, req.query, config);
    if (pack.error) return sendError(res, pack.status, pack.error);
    res.type("text/csv").send(csv(pack.rows));
  });

  app.get("/api/buildings/:id/committee-report", requireUser, async (req, res) => {
    const built = await committeePack(db, config, req.user, req.params.id, req.query.month);
    if (built.error) return sendError(res, built.status, built.error);
    sendPack(res, built, false);
  });

  app.get("/api/buildings/:id/committee-report.pdf", requireUser, async (req, res) => {
    const built = await committeePack(db, config, req.user, req.params.id, req.query.month);
    if (built.error) return sendError(res, built.status, built.error);
    sendPack(res, built, true);
  });

  app.get("/api/buildings/:id/committee-report.csv", requireUser, async (req, res) => {
    const built = await committeePack(db, config, req.user, req.params.id, req.query.month);
    if (built.error) return sendError(res, built.status, built.error);
    res.type("text/csv").send(csv(built.csvRows || []));
  });

  app.post("/api/buildings/:id/committee-report/submit", requireJson, requireUser, async (req, res) => {
    const building = await managedBuilding(db, req.user, req.params.id);
    if (!building) return sendError(res, 404, "That building is not on your account.");
    if (building.world === "private") return sendError(res, 400, "A private rental uses an owner statement, not a committee report.");
    const month = String(req.body?.month || previousMonth(melbourneDay()));
    if (!/^\d{4}-\d{2}$/.test(month)) return sendError(res, 400, "Choose a month as YYYY-MM.");
    if (melbourneDay() < monthEnd(month)) return sendError(res, 400, "You can submit the Monthly Maintenance Report on the last day of the month.");
    const emails = splitEmails(building.committee_emails);
    if (!emails.length) return sendError(res, 400, "Add the committee email addresses first.");
    if (await submitted(db, building.id, "committee", month)) return sendError(res, 400, "That month has already been submitted. The copy stays as it was sent.");
    const built = await committeePack(db, config, req.user, building.id, month);
    const id = await storeReport(db, { building, kind: "committee", period: month, html: built.html, sentTo: emails.join(", "), sentBy: req.user.name });
    for (const to of emails) {
      await mail.send({
        to,
        subject: "Monthly Maintenance Report " + month + " — " + building.name,
        text: "The Monthly Maintenance Report for " + building.name + " (" + month + ") is ready. Print or save it as a PDF from " + APP_NAME + ". The submitted copy does not change.\n\n" + built.text
      });
    }
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "report.committee_submitted", subjectType: "building", subjectId: building.id, detail: { month } });
    res.status(201).json({ id, sentTo: emails });
  });

  app.get("/api/buildings/:id/owner-statement", requireUser, async (req, res) => {
    const built = await statementPack(db, config, req.user, req.params.id, req.query.month);
    if (built.error) return sendError(res, built.status, built.error);
    sendPack(res, built, false);
  });

  app.get("/api/buildings/:id/owner-statement.pdf", requireUser, async (req, res) => {
    const built = await statementPack(db, config, req.user, req.params.id, req.query.month);
    if (built.error) return sendError(res, built.status, built.error);
    sendPack(res, built, true);
  });

  app.get("/api/buildings/:id/owner-statement.csv", requireUser, async (req, res) => {
    const built = await statementPack(db, config, req.user, req.params.id, req.query.month);
    if (built.error) return sendError(res, built.status, built.error);
    res.type("text/csv").send(csv(built.csvRows || []));
  });

  app.post("/api/buildings/:id/owner-statement/send", requireJson, requireUser, async (req, res) => {
    const building = await managedBuilding(db, req.user, req.params.id);
    if (!building) return sendError(res, 404, "That building is not on your account.");
    if (building.world !== "private") return sendError(res, 400, "Owner statements are for a private rental.");
    if (!building.owner_email) return sendError(res, 400, "Add the property owner’s email first.");
    const month = String(req.body?.month || previousMonth(melbourneDay()));
    const built = await statementPack(db, config, req.user, building.id, month);
    const id = await storeReport(db, { building, kind: "statement", period: month, html: built.html, sentTo: building.owner_email, sentBy: req.user.name });
    await mail.send({ to: building.owner_email, subject: "Owner statement " + month + " — " + building.name, text: built.text });
    res.status(201).json({ id, sentTo: building.owner_email });
  });

  app.get("/api/jobs/:id/job-report", requireUser, async (req, res) => {
    const built = await jobReportPack(db, config, req.user, req.params.id);
    if (built.error) return sendError(res, built.status, built.error);
    sendPack(res, built, false);
  });

  app.get("/api/jobs/:id/job-report.pdf", requireUser, async (req, res) => {
    const built = await jobReportPack(db, config, req.user, req.params.id);
    if (built.error) return sendError(res, built.status, built.error);
    sendPack(res, built, true);
  });

  app.post("/api/jobs/:id/job-report/send", requireJson, requireUser, async (req, res) => {
    const job = await finishedJob(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That finished job is not on your account.");
    if (req.user.role !== "property_manager") return sendError(res, 403, "Job reports to an owner are for a property manager.");
    if (!job.owner_email) return sendError(res, 400, "Add the property owner’s email first.");
    const built = await jobReportPack(db, config, req.user, job.id);
    const id = await storeReport(db, {
      building: { id: job.building_id, organisation_id: job.organisation_id },
      kind: "job",
      period: job.id,
      html: built.html,
      sentTo: job.owner_email,
      sentBy: req.user.name
    });
    await mail.send({ to: job.owner_email, subject: "Job report — " + job.title, text: built.text });
    res.status(201).json({ id, sentTo: job.owner_email });
  });

  app.get("/api/reports/submitted/:id", requireUser, async (req, res) => {
    const row = await db.prepare("SELECT * FROM submitted_reports WHERE id = ? AND organisation_id = ?").get(req.params.id, req.user.organisation_id);
    if (!row || !MANAGER.has(req.user.role)) return sendError(res, 404, "That submitted report is not on your account.");
    res.type("html").send(row.html);
  });
}

function sendPack(res, pack, asPdf) {
  if (pack.error) return res.status(pack.status).json({ error: pack.error });
  if (asPdf) {
    res.setHeader("Content-Type", "application/pdf");
    res.send(buildPdf(pack.lines));
    return;
  }
  res.type("html").send(pack.html);
}

export async function chaseMissingInvoices(db, mail, now = new Date()) {
  const today = melbourneDay(now);
  const rows = await db.prepare(`SELECT jobs.*, users.email AS contractor_email FROM jobs
    LEFT JOIN users ON users.id = jobs.contractor_user_id
    WHERE jobs.stage IN ('accepted', 'released') AND jobs.contractor_user_id IS NOT NULL`).all();
  let sent = 0;
  for (const job of rows) {
    const invoice = await db.prepare("SELECT 1 AS ok FROM job_invoices WHERE job_id = ? AND status = 'received'").get(job.id);
    if (invoice || !job.contractor_email) continue;
    const started = await acceptedOn(db, job);
    if (!started || wholeDays(started, today) < 7) continue;
    const chase = await db.prepare("SELECT * FROM invoice_chases WHERE job_id = ?").get(job.id);
    if (chase && wholeDays(chase.last_at.slice(0, 10), today) < 7) continue;
    await mail.send({
      to: job.contractor_email,
      subject: "A reminder to send the invoice for " + (job.work_order || job.title),
      text: `Hello,\n\nThis is a polite reminder to upload the invoice for "${job.title}". The work is finished and the invoice is not in yet.\n\nThe building can still post new jobs. You can still be paid once the invoice is received.\n\n${APP_NAME}`
    });
    if (chase) await db.prepare("UPDATE invoice_chases SET last_at = ?, count = count + 1 WHERE job_id = ?").run(now.toISOString(), job.id);
    else await db.prepare("INSERT INTO invoice_chases (job_id, last_at, count) VALUES (?, ?, 1)").run(job.id, now.toISOString());
    sent += 1;
  }
  return sent;
}

export async function sendScheduledReports(db, mail, now = new Date(), config = {}) {
  const day = melbourneDay(now);
  const weekday = new Date(day + "T12:00:00Z").getUTCDay();
  const managers = await db.prepare("SELECT * FROM users WHERE role IN ('building_manager', 'oc_manager', 'property_manager') AND report_schedule != 'off'").all();
  let sent = 0;
  for (const user of managers) {
    const org = await db.prepare("SELECT world FROM organisations WHERE id = ?").get(user.organisation_id);
    const due = user.report_schedule === "monthly" ? day.endsWith("-01")
      : user.report_schedule === "weekly" ? weekday === 1
        : user.report_schedule === "fortnightly" ? weekday === 1 && wholeDays("2026-01-05", day) % 14 === 0
          : false;
    if (!due || user.report_last_on === day) continue;
    const viewer = { ...user, world: org?.world || "" };
    const pack = await summaryFor(db, viewer, { kind: user.report_schedule === "monthly" ? "monthly" : user.report_schedule, today: day }, config);
    if (pack.error) continue;
    await mail.send({ to: user.email, subject: pack.title, text: pack.text });
    await db.prepare("UPDATE users SET report_last_on = ? WHERE id = ?").run(day, user.id);
    sent += 1;
  }
  return sent;
}

async function summaryFor(db, user, query, config = {}) {
  if (!MANAGER.has(user.role)) return { error: "Only a manager can open reports.", status: 403 };
  const settings = await moneySettings(db, config);
  const kind = KINDS.includes(query.kind) ? query.kind : "monthly";
  const today = String(query.today || melbourneDay());
  const range = rangeFor(kind, today, query.month);
  const buildings = (await assignedBuildings(db, user)).filter(row => !query.buildingId || row.id === query.buildingId);
  if (query.buildingId && !buildings.length) return { error: "That building is not on your account.", status: 404 };
  const jobs = (await Promise.all(buildings.map(building => jobsTouching(db, building, range)))).flat();
  const completed = jobs.filter(job => inRange(job.closed_at, range) || (job.stage === "released" && inRange(job.created_at, range) && !job.closed_at));
  const raised = jobs.filter(job => inRange(job.created_at, range));
  const emergencies = raised.filter(job => job.urgency === "emergency");
  const missing = [];
  for (const job of completed) if (!(await hasInvoice(db, job.id))) missing.push(job);
  const spend = completed.reduce((sum, job) => sum + Number(job.approved_cents || 0), 0);
  const gstSummary = await invoiceGstSummary(db, completed);
  const label = { weekly: "Weekly", fortnightly: "Fortnightly", monthly: "Monthly", quarterly: "Quarterly" }[kind];
  const title = label + " summary";
  const lines = [
    title,
    user.organisation_name || user.name,
    range.start + " to " + range.end,
    "Jobs completed: " + completed.length,
    "Requests raised: " + raised.length,
    "Approved spend: " + money(spend),
    "Emergencies: " + emergencies.length,
    "Invoices missing: " + missing.length,
    platformFeeGstNote(settings.gstOnFee),
    "Contractor tax invoices this period: " + gstSummary.withGst + (gstSummary.gstCents ? " (GST total " + money(gstSummary.gstCents) + ")" : ""),
    "",
    "Work completed"
  ];
  if (!completed.length) lines.push("No jobs were completed in this period.");
  for (const job of completed) lines.push(job.title + " · " + job.building_name + " · " + money(job.approved_cents) + (await hasInvoice(db, job.id) ? " · Invoice in" : " · No invoice yet"));
  lines.push("", "Spend by budget code");
  for (const building of buildings) {
    const spendPack = await budgetSpendForBuilding(db, building, range, await jobsTouching(db, building, range));
    lines.push(...budgetSpendLines(building.name, range.start + " to " + range.end, spendPack));
  }
  lines.push("", "Print or save as PDF. Amounts are the agreed prices. A late invoice never stops a building from posting a job.");
  const rows = [["Completed date", "Building", "Job", "Work order", "Agreed price", "Invoice", "GST"]];
  for (const job of completed) {
    const invoice = await db.prepare("SELECT number, gst FROM job_invoices WHERE job_id = ? AND status = 'received' ORDER BY created_at DESC LIMIT 1").get(job.id);
    rows.push([
      (job.closed_at || "").slice(0, 10),
      job.building_name,
      job.title,
      job.work_order || "",
      (Number(job.approved_cents || 0) / 100).toFixed(2),
      invoice ? invoice.number : "",
      invoice?.gst ? "yes" : "no"
    ]);
  }
  for (const building of buildings) {
    const spendPack = await budgetSpendForBuilding(db, building, range, await jobsTouching(db, building, range));
    rows.push([]);
    rows.push([building.name]);
    rows.push(...budgetSpendCsvRows(spendPack));
  }
  return { html: page(title, lines), lines, rows, title, text: lines.join("\n"), range };
}

async function budgetCodeLabel(db, codeId) {
  if (!codeId) return "";
  const row = await db.prepare("SELECT name, reference FROM budget_codes WHERE id = ?").get(codeId);
  if (!row) return "Archived code";
  return row.reference ? row.name + " · " + row.reference : row.name;
}

async function committeePack(db, config, user, buildingId, monthValue) {
  const building = await managedBuilding(db, user, buildingId);
  if (!building) return { error: "That building is not on your account.", status: 404 };
  if (building.world === "private") return { error: "A private rental uses an owner statement, not a committee report.", status: 400 };
  const month = String(monthValue || previousMonth(melbourneDay()));
  if (!/^\d{4}-\d{2}$/.test(month)) return { error: "Choose a month as YYYY-MM.", status: 400 };
  const range = monthRange(month);
  const settings = await moneySettings(db, config);
  const jobs = await jobsTouching(db, building, range);
  const completed = jobs.filter(job => inRange(job.closed_at, range));
  const spend = completed.reduce((sum, job) => sum + Number(job.approved_cents || 0), 0);
  const gstSummary = await invoiceGstSummary(db, completed);
  const lines = [
    "Monthly Maintenance Report",
    building.name,
    month,
    "Prepared by " + user.name,
    "Goes to: " + (building.committee_emails || "no committee emails yet"),
    "Jobs completed: " + completed.length,
    ...(await maintenanceBudgetLines(db, building, month, spend)),
    platformFeeGstNote(settings.gstOnFee),
    "Contractor tax invoices: " + gstSummary.withGst + (gstSummary.gstCents ? " (GST total " + money(gstSummary.gstCents) + ")" : "")
  ];
  if (!completed.length) lines.push("No jobs were completed in this month.");
  for (const job of completed) {
    const codeBit = job.budget_code_id ? await budgetCodeLabel(db, job.budget_code_id) : "";
    const links = jobDocumentLinks(job.id);
    lines.push(job.title + " · " + (job.work_order || "no work order") + (codeBit ? " · " + codeBit : "") + " · " + money(job.approved_cents)
      + " · Quote, work order and invoice: same job documents in the app");
  }
  const spendPack = await budgetSpendForBuilding(db, building, range, jobs);
  lines.push(...budgetSpendLines(building.name, month, spendPack));
  lines.push("Download or email this report from Maintenance reports. The submitted copy stays as it was sent.");
  lines.push("Print or save as PDF from the report page.");
  const csvRows = [["Job", "Work order", "Budget code", "Agreed price"]];
  for (const job of completed) {
    csvRows.push([job.title, job.work_order || "", await budgetCodeLabel(db, job.budget_code_id || ""), (Number(job.approved_cents || 0) / 100).toFixed(2)]);
  }
  csvRows.push(...budgetSpendCsvRows(spendPack));
  return { html: page("Monthly Maintenance Report", lines), lines, csvRows, text: lines.join("\n"), title: "Monthly Maintenance Report" };
}

async function statementPack(db, config, user, buildingId, monthValue) {
  const building = await managedBuilding(db, user, buildingId);
  if (!building) return { error: "That building is not on your account.", status: 404 };
  if (building.world !== "private") return { error: "Owner statements are for a private rental.", status: 400 };
  const month = String(monthValue || previousMonth(melbourneDay()));
  const range = monthRange(month);
  const settings = await moneySettings(db, config);
  const jobs = await jobsTouching(db, building, range);
  const completed = jobs.filter(job => inRange(job.closed_at, range));
  const limit = settings.maxPayDays || 14;
  const lines = [
    "Owner statement",
    building.name,
    month,
    "For " + (building.owner_name || "the property owner"),
    "Prepared by " + user.name,
    "Work completed"
  ];
  if (!completed.length) lines.push("No work was completed this month.");
  for (const job of completed) {
    const codeBit = job.budget_code_id ? await budgetCodeLabel(db, job.budget_code_id) : "";
    lines.push(job.title + (codeBit ? " · " + codeBit : "") + " · " + money(job.approved_cents));
  }
  const spendPack = await budgetSpendForBuilding(db, building, range, jobs);
  lines.push(...budgetSpendLines(building.name, month, spendPack));
  lines.push("Payment terms are limited to " + limit + " days after the final invoice so the contractor is paid on time.");
  if (building.owner_standing_limit_cents != null) {
    lines.push("Owner standing spending limit from the management agreement: $" + (building.owner_standing_limit_cents / 100).toFixed(2));
  } else {
    lines.push("Owner standing spending limit: not set in the app (no limit is not unlimited authority).");
  }
  lines.push("This statement is for information. Payments are made in the app.");
  const csvRows = [["Job", "Budget code", "Agreed price"]];
  for (const job of completed) {
    csvRows.push([job.title, await budgetCodeLabel(db, job.budget_code_id || ""), (Number(job.approved_cents || 0) / 100).toFixed(2)]);
  }
  csvRows.push(...budgetSpendCsvRows(spendPack));
  return { html: page("Owner statement", lines), lines, csvRows, text: lines.join("\n"), title: "Owner statement" };
}

async function jobReportPack(db, config, user, jobId) {
  const job = await finishedJob(db, user, jobId);
  if (!job) return { error: "That finished job is not on your account.", status: 404 };
  const settings = await moneySettings(db, config);
  const invoice = await db.prepare("SELECT number, amount_cents, gst FROM job_invoices WHERE job_id = ? AND status = 'received' ORDER BY created_at DESC LIMIT 1").get(job.id);
  const links = jobDocumentLinks(job.id);
  const lines = [
    "Job report",
    job.title,
    job.building_name,
    "Prepared by " + user.name + (job.owner_name ? " for " + job.owner_name : ""),
    "Work order: " + (job.work_order || "not issued"),
    "Agreed price: " + money(job.approved_cents),
    invoice
      ? (invoice.gst
        ? "Tax invoice " + invoice.number + " · " + money(invoice.amount_cents) + " (includes GST)"
        : "Invoice " + invoice.number + " · " + money(invoice.amount_cents))
      : "Invoice: not received yet",
    platformFeeGstNote(settings.gstOnFee),
    "Quote: " + links.quote,
    "Work order: " + links.workOrder,
    "Invoice document: " + links.invoice,
    "Managers and contractors open the same quote, work order and invoice from the job.",
    "",
    "Owner approval records",
    ...(await approvalLinesForJobReport(db, job.building_id, job.id)),
    "",
    ...(await fixRequestReportLines(db, job, config.publicBaseUrl || "")),
    "This report was generated from the job record. Download or email it from Maintenance reports."
  ];
  return { html: page("Job report", lines), lines, text: lines.join("\n"), title: "Job report" };
}

async function finishedJob(db, user, id) {
  if (user.role !== "property_manager") return null;
  return await db.prepare(`SELECT jobs.*, buildings.name AS building_name, buildings.owner_name, buildings.owner_email, buildings.organisation_id
    FROM jobs JOIN buildings ON buildings.id = jobs.building_id
    JOIN building_assignments ON building_assignments.building_id = buildings.id
    WHERE jobs.id = ? AND jobs.organisation_id = ? AND building_assignments.user_id = ?
      AND jobs.stage IN ('accepted', 'released')`).get(id, user.organisation_id, user.id);
}

async function jobsTouching(db, building, range) {
  return await db.prepare(`SELECT jobs.*, ? AS building_name FROM jobs
    WHERE building_id = ? AND (
      substr(created_at, 1, 10) BETWEEN ? AND ?
      OR (closed_at != '' AND substr(closed_at, 1, 10) BETWEEN ? AND ?)
    )`).all(building.name, building.id, range.start, range.end, range.start, range.end);
}

async function hasInvoice(db, jobId) {
  return !!await db.prepare("SELECT 1 AS ok FROM job_invoices WHERE job_id = ? AND status = 'received'").get(jobId);
}

async function acceptedOn(db, job) {
  const event = await db.prepare("SELECT at FROM job_events WHERE job_id = ? AND body LIKE '%accepted%' ORDER BY at ASC LIMIT 1").get(job.id);
  return String(event?.at || job.closed_at || job.created_at || "").slice(0, 10);
}

async function assignedBuildings(db, user) {
  return await db.prepare(`SELECT buildings.* FROM buildings
    JOIN building_assignments ON building_assignments.building_id = buildings.id
    WHERE buildings.organisation_id = ? AND building_assignments.user_id = ? AND buildings.archived = 0`).all(user.organisation_id, user.id);
}

async function managedBuilding(db, user, id) {
  if (!MANAGER.has(user.role)) return null;
  return await db.prepare(`SELECT buildings.* FROM buildings
    JOIN building_assignments ON building_assignments.building_id = buildings.id
    WHERE buildings.id = ? AND buildings.organisation_id = ? AND building_assignments.user_id = ?`).get(id, user.organisation_id, user.id);
}

async function submitted(db, buildingId, kind, period) {
  return await db.prepare("SELECT id FROM submitted_reports WHERE building_id = ? AND kind = ? AND period = ?").get(buildingId, kind, period);
}

async function storeReport(db, { building, kind, period, html, sentTo, sentBy }) {
  const id = newId();
  await db.prepare(`INSERT INTO submitted_reports (id, building_id, organisation_id, kind, period, html, sent_to, sent_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, building.id, building.organisation_id, kind, period, html, sentTo, sentBy, new Date().toISOString());
  return id;
}

function melbourneDay(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

function rangeFor(kind, today, month) {
  if (kind === "monthly") return monthRange(String(month || today.slice(0, 7)));
  if (kind === "quarterly") return quarterRange(String(month || today.slice(0, 7)));
  return spanEnding(today, kind === "weekly" ? 7 : 14);
}

function monthRange(month) {
  const [year, mon] = month.split("-").map(Number);
  const end = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  return { start: month + "-01", end: month + "-" + String(end).padStart(2, "0") };
}

function quarterRange(month) {
  const [year, mon] = month.split("-").map(Number);
  const startMonth = Math.floor((mon - 1) / 3) * 3 + 1;
  const start = year + "-" + String(startMonth).padStart(2, "0") + "-01";
  const end = new Date(Date.UTC(year, startMonth + 2, 0)).toISOString().slice(0, 10);
  return { start, end };
}

function monthEnd(month) {
  return monthRange(month).end;
}

function previousMonth(day) {
  const [year, month] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7);
}

function spanEnding(day, length) {
  const [year, month, date] = day.split("-").map(Number);
  const end = new Date(Date.UTC(year, month - 1, date));
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - (length - 1));
  return { start: start.toISOString().slice(0, 10), end: day };
}

function inRange(value, range) {
  const day = String(value || "").slice(0, 10);
  return day.length === 10 && day >= range.start && day <= range.end;
}

function wholeDays(fromDay, toDay) {
  return Math.floor((Date.parse(toDay + "T00:00:00Z") - Date.parse(fromDay + "T00:00:00Z")) / 86400000);
}

function splitEmails(value) {
  return String(value || "").split(",").map(item => item.trim()).filter(Boolean);
}

function page(title, lines) {
  const body = lines.map((line, index) => {
    if (!line) return "";
    if (index === 0) return "<h1>" + esc(line) + "</h1>";
    return "<p>" + esc(line) + "</p>";
  }).join("");
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font-family:"Plus Jakarta Sans",sans-serif;margin:32px;color:#15201C}h1{font-size:28px}p{line-height:1.45}@media print{.noprint{display:none}}</style></head>
<body>${body}<p class="noprint"><button onclick="print()">Print or save as PDF</button></p></body></html>`;
}

function csv(rows) {
  return rows.map(row => row.map(cell => `"${String(cell).replaceAll('"', '""')}"`).join(",")).join("\n");
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

