import { sendDueAlerts, sendOwnerPendingDocumentReminders } from "./documents.js";
import { deliverNotice, flushQueuedPushes } from "./notify.js";
import { chaseOverdueRequests } from "./payment-requests.js";
import { chaseMissingInvoices, sendScheduledReports } from "./reports-pack.js";
import { applyTemplate } from "./mail.js";
import { captureExpiringHolds, moneySettings, releaseJobPayments, tryReleaseArrivalDeposits } from "./payments.js";
import path from "node:path";
import { APP_NAME } from "./branding.js";
import { backupDatabase } from "./db-safety.js";
import { processMaintenancePlans } from "./maintenance-plans.js";
import { retryFailedSupportEmails } from "./support.js";
import { expireOwnerApprovalLinks, remindOwnerApprovalLinks } from "./owner-approval-links.js";
import { runChloeGovernanceTimers } from "./chloe-governance.js";

function todayIn(timeZone, now) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export async function releaseExpiredReviews(db, config, now = new Date()) {
  const due = await db.prepare(`SELECT * FROM jobs
    WHERE stage IN ('review0', 'review1') AND review_ends_at != '' AND review_ends_at <= ?`).all(now.toISOString());
  let released = 0;
  for (const job of due) {
    await releaseJobPayments(db, config, job);
    await db.prepare("UPDATE jobs SET stage = 'released' WHERE id = ?").run(job.id);
    await db.prepare("INSERT INTO job_events (job_id, at, actor_name, body) VALUES (?, ?, ?, ?)").run(
      job.id, now.toISOString(), APP_NAME,
      "The review window ended with no manager action, so the held payment was released."
    );
    released += 1;
  }
  return released;
}

function urgentJob(job) {
  return job.urgency === "urgent" || job.urgency === "after_hours" || job.urgency === "emergency";
}

export async function watchDeposits(db, mail, config, now = new Date()) {
  const settings = await moneySettings(db, config);
  const jobs = await db.prepare("SELECT * FROM jobs WHERE needs_prepay = 1 AND stage = 'approved' AND deposit_due_at != ''").all();
  let reminded = 0;
  let lapsed = 0;
  for (const job of jobs) {
    const paid = await db.prepare("SELECT 1 AS ok FROM payments WHERE job_id = ? AND status = 'succeeded'").get(job.id);
    if (paid) continue;
    const due = Date.parse(job.deposit_due_at);
    const hours = urgentJob(job) ? settings.urgentDepositHours : settings.depositHours;
    const halfway = due - (hours * 3600 * 1000) / 2;
    if (!job.deposit_reminded_at && now.getTime() >= halfway && now.getTime() < due) {
      const manager = await db.prepare("SELECT email FROM users WHERE id = ?").get(job.created_by);
      if (manager?.email) {
        const note = await applyTemplate(db, "deposit-reminder", "The deposit is still unpaid", `The deposit for "${job.title}" is still unpaid. Pay it before ${job.deposit_due_at} or the approval will lapse. No fee has been charged.`, { title: job.title, due: job.deposit_due_at });
        await mail.send({ to: manager.email, subject: note.subject, text: note.text });
      }
      await db.prepare("UPDATE jobs SET deposit_reminded_at = ? WHERE id = ?").run(now.toISOString(), job.id);
      reminded += 1;
    }
    if (now.getTime() >= due) {
      if (job.awarded_quote_id) await db.prepare("UPDATE quotes SET status = 'open' WHERE id = ?").run(job.awarded_quote_id);
      const contractor = await db.prepare("SELECT email FROM users WHERE id = ?").get(job.contractor_user_id);
      await db.prepare(`UPDATE jobs SET stage = 'open', approved_cents = NULL, awarded_quote_id = NULL, contractor_user_id = NULL,
        needs_prepay = 0, pay_after = 1, deposit_due_at = '', deposit_reminded_at = '' WHERE id = ?`).run(job.id);
      await db.prepare("INSERT INTO job_events (job_id, at, actor_name, body) VALUES (?, ?, ?, ?)").run(
        job.id, now.toISOString(), APP_NAME, "The deposit was not paid in time. The approval has lapsed. No fee was charged."
      );
      if (contractor?.email) {
        const note = await applyTemplate(db, "deposit-lapsed", "The approval has lapsed", `The manager did not pay the deposit for "${job.title}" in time. You are free. No fee was charged and no money moved.`, { title: job.title });
        await mail.send({ to: contractor.email, subject: note.subject, text: note.text });
      }
      lapsed += 1;
    }
  }
  return { reminded, lapsed };
}

export async function remindOpenReviews(db, mail, config, now = new Date()) {
  const jobs = await db.prepare(`SELECT * FROM jobs
    WHERE stage IN ('review0', 'review1') AND review_ends_at != '' AND review_reminded_at = ''`).all();
  let reminded = 0;
  for (const job of jobs) {
    const end = Date.parse(job.review_ends_at);
    if (!Number.isFinite(end)) continue;
    if (now.getTime() < end - 24 * 3600 * 1000 || now.getTime() >= end) continue;
    const manager = await db.prepare("SELECT id, email FROM users WHERE id = ?").get(job.created_by);
    if (manager?.id) {
      const note = await applyTemplate(db, "review-reminder", "24 hours left to review the work", `You have about 24 hours left to accept or challenge "${job.title}". If you do nothing, the review window still ends at ${job.review_ends_at}.`, { title: job.title, due: job.review_ends_at });
      await deliverNotice(db, mail, config, {
        userId: manager.id,
        email: manager.email,
        event: "review",
        subject: note.subject,
        text: note.text
      }, now);
    }
    await db.prepare("UPDATE jobs SET review_reminded_at = ? WHERE id = ?").run(now.toISOString(), job.id);
    reminded += 1;
  }
  return reminded;
}

export async function releaseDueArrivalDeposits(db, config, now = new Date()) {
  const jobs = await db.prepare(`SELECT * FROM jobs
    WHERE arrival_status = 'arrived' AND arrival_release_due_at != '' AND arrival_release_due_at <= ? AND arrival_dispute_at = ''`).all(now.toISOString());
  let released = 0;
  for (const job of jobs) {
  const paid = await tryReleaseArrivalDeposits(db, config, job, now);
    released += paid.length;
  }
  return released;
}

export async function runDueTimers(db, mail, config, now = new Date()) {
  const maintenancePlans = await processMaintenancePlans(db, mail, config, now);
  const queuedPushes = await flushQueuedPushes(db, config, now);
  const alerts = await sendDueAlerts(db, mail, config, todayIn("Australia/Melbourne", now));
  const ownerDocReminders = await sendOwnerPendingDocumentReminders(db, mail, config, now);
  const reviews = await remindOpenReviews(db, mail, config, now);
  const released = await releaseExpiredReviews(db, config, now);
  const arrivalDeposits = await releaseDueArrivalDeposits(db, config, now);
  const deposits = await watchDeposits(db, mail, config, now);
  const captures = await captureExpiringHolds(db, config, now);
  const overdue = await chaseOverdueRequests(db, mail, config, now);
  const invoices = await chaseMissingInvoices(db, mail, now);
  const supportEmails = await retryFailedSupportEmails(db, mail, config);
  const ownerLinkExpired = await expireOwnerApprovalLinks(db, mail, config, now);
  const ownerLinkReminders = await remindOwnerApprovalLinks(db, mail, config, now);
  const settings = await moneySettings(db, config);
  const chloeGovernance = await runChloeGovernanceTimers(db, mail, config, settings, now);
  return { maintenancePlans, alerts, ownerDocReminders, released, arrivalDeposits, deposits, captures, reviews, overdue, invoices, queuedPushes, supportEmails, ownerLinkExpired, ownerLinkReminders, chloeGovernance };
}

export async function runMaintenance(db, mail, config, now = new Date()) {
  const due = await runDueTimers(db, mail, config, now);
  const reports = await sendScheduledReports(db, mail, now, config);
  let backup = null;
  if (!config.databaseUrl && config.databasePath && config.backupPath) {
    const day = todayIn("Australia/Melbourne", now);
    const dest = path.join(config.backupPath, `strata-${day}.db`);
    backup = await backupDatabase(db, dest);
  }
  return { ...due, reports, backup };
}

export function melbourneDay(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

function shiftDay(day, amount) {
  const [year, month, date] = day.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, date + amount));
  return next.toISOString().slice(0, 10);
}

export function missedMaintenanceDays(last, today, cap = 14) {
  if (!last || last >= today) return [today];
  const days = [];
  let cursor = shiftDay(last, 1);
  while (cursor <= today && days.length < cap + 8) {
    days.push(cursor);
    cursor = shiftDay(cursor, 1);
  }
  return days.slice(-cap);
}

export async function catchUpMaintenance(db, mail, config, now = new Date()) {
  const today = melbourneDay(now);
  const last = (await moneySettings(db, config)).maintenanceRanOn || "";
  const days = missedMaintenanceDays(last, today);
  const results = [];
  for (const day of days) {
    const when = day === today ? now : new Date(day + "T03:00:00.000Z");
    results.push(await runMaintenance(db, mail, config, when));
  }
  await db.prepare("UPDATE platform_settings SET maintenance_ran_on = ? WHERE id = 'main'").run(today);
  return { days, results };
}

let dueTimerHandle = null;
let lastDailyMaintenanceDay = "";

function timerTickMs(config) {
  const ms = Number(config.timerTickMs || 60_000);
  return Math.min(300_000, Math.max(15_000, ms));
}

export function stopServerTimers() {
  if (dueTimerHandle) clearInterval(dueTimerHandle);
  dueTimerHandle = null;
  lastDailyMaintenanceDay = "";
}

export function startServerTimers({ db, mail, config }) {
  stopServerTimers();
  const log = (err) => console.error("The server timers failed:", err instanceof Error ? err.message : "unknown error");
  lastDailyMaintenanceDay = melbourneDay();
  const tick = async () => {
    try {
      await runDueTimers(db, mail, config);
      const today = melbourneDay();
      if (today !== lastDailyMaintenanceDay) {
        lastDailyMaintenanceDay = today;
        await catchUpMaintenance(db, mail, config);
      }
    } catch (err) {
      log(err);
    }
  };
  (async () => {
    await catchUpMaintenance(db, mail, config);
    await runDueTimers(db, mail, config);
    dueTimerHandle = setInterval(() => { tick().catch(log); }, timerTickMs(config));
    if (typeof dueTimerHandle.unref === "function") dueTimerHandle.unref();
  })().catch(log);
  return { stop: stopServerTimers };
}

/** @deprecated use startServerTimers */
export const startMaintenance = startServerTimers;
