import { createHash } from "node:crypto";
import { audit } from "./db.js";
import { newId } from "./ids.js";
import { deliverNotice } from "./notify.js";
import { applyTemplate } from "./mail.js";
import { searchSources, ensureSources } from "./regulations.js";
import { APP_NAME } from "./branding.js";

export const DEFAULT_PLATFORM_AI_CAP_CENTS = 10_000;
export const PLATFORM_ALERT_THRESHOLDS = [50, 80, 95, 100];
const JURISDICTION = "Victoria, Australia";

export function monthKey(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit" }).format(now);
}

export function melbourneDay(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export function platformAiCapCents(settings) {
  const raw = settings?.platformAiCapCents;
  if (raw == null || !Number.isFinite(Number(raw))) return DEFAULT_PLATFORM_AI_CAP_CENTS;
  return Math.max(0, Number(raw));
}

export async function platformSpentCents(db, month) {
  return (await db.prepare("SELECT COALESCE(SUM(cost_cents), 0) AS n FROM ai_uses WHERE month = ? AND demo = 0").get(month)).n;
}

export async function orgSpentCents(db, organisationId, month) {
  if (!organisationId) return 0;
  return (await db.prepare(`SELECT COALESCE(SUM(ai_uses.cost_cents), 0) AS n FROM ai_uses
    JOIN users ON users.id = ai_uses.user_id
    WHERE ai_uses.month = ? AND ai_uses.demo = 0 AND users.organisation_id = ?`).get(month, organisationId)).n;
}

export async function platformAiStatus(db, settings, now = new Date()) {
  const month = monthKey(now);
  const cap = platformAiCapCents(settings);
  const spent = await platformSpentCents(db, month);
  const remaining = Math.max(0, cap - spent);
  const paused = cap > 0 && spent >= cap;
  const percent = cap > 0 ? Math.min(100, Math.round((spent / cap) * 100)) : 0;
  return { month, capCents: cap, spentCents: spent, remainingCents: remaining, paused, percent };
}

export async function assertChloeAllowed(db, settings, user, now = new Date()) {
  const status = await platformAiStatus(db, settings, now);
  if (status.paused) {
    return {
      error: `${APP_NAME}'s AI assistant is paused for this month because the platform AI budget is used. The rest of the app still works. Document checks can be reviewed manually in Back office.`,
      status: 403,
      paused: true
    };
  }
  if (settings.orgAiFairUseEnabled && user.organisation_id) {
    const orgCap = Number(settings.orgAiFairUseCapCents);
    if (Number.isFinite(orgCap) && orgCap > 0) {
      const orgSpent = await orgSpentCents(db, user.organisation_id, status.month);
      if (orgSpent >= orgCap) {
        return {
          error: "This organisation has reached its fair-use AI limit for the month. The platform owner can change that in Back office.",
          status: 403,
          paused: false
        };
      }
    }
  }
  return { ok: true, platform: status };
}

async function platformOwners(db) {
  return await db.prepare("SELECT id, email FROM users WHERE role = 'platform_owner'").all();
}

export async function processPlatformSpendAlerts(db, mail, config, settings, now = new Date()) {
  const status = await platformAiStatus(db, settings, now);
  const month = status.month;
  for (const threshold of PLATFORM_ALERT_THRESHOLDS) {
    const limitCents = Math.round((status.capCents * threshold) / 100);
    if (status.spentCents < limitCents) continue;
    const sent = await db.prepare("SELECT 1 AS ok FROM ai_platform_spend_alerts WHERE month = ? AND threshold = ?").get(month, threshold);
    if (sent) continue;
    const owners = await platformOwners(db);
    const dollars = (cents) => "A$" + (Number(cents) / 100).toFixed(2);
    let subject;
    let text;
    if (threshold >= 100) {
      subject = "Platform AI budget used for the month";
      text = `Chloe is paused until next month. Used ${dollars(status.spentCents)} of ${dollars(status.capCents)}. Open Back office → AI Assistant to raise the limit.`;
    } else {
      subject = `Platform AI spend at ${threshold}%`;
      text = `Used ${dollars(status.spentCents)} of ${dollars(status.capCents)} this month (${threshold}% alert). Open Back office → AI Assistant for details.`;
    }
    for (const owner of owners) {
      const body = threshold >= 100
        ? text + "\n\nRaise limit: sign in and open Back office → AI Assistant → Raise monthly budget."
        : text;
      await deliverNotice(db, mail, config, { userId: owner.id, email: owner.email, event: "chloe_spend", subject, text: body }, now);
      if (owner.email) {
        const note = await applyTemplate(db, "chloe-spend-alert", subject, body, { threshold, spent: status.spentCents, cap: status.capCents });
        await mail.send({ to: owner.email, subject: note.subject, text: note.text });
      }
    }
    await db.prepare("INSERT INTO ai_platform_spend_alerts (month, threshold, sent_at) VALUES (?, ?, ?)").run(month, threshold, now.toISOString());
  }
}

export async function recordDocumentReadFailure(db, documentId, userId) {
  await db.prepare(`INSERT INTO ai_document_read_failures (id, document_id, contractor_user_id, created_at, resolved)
    VALUES (?, ?, ?, ?, 0)`).run(newId(), documentId, userId, new Date().toISOString());
}

export async function logChloeUnanswered(db, user, message) {
  await db.prepare(`INSERT INTO chloe_unanswered (id, user_id, message_redacted, created_at, resolved)
    VALUES (?, ?, ?, ?, 0)`).run(newId(), user.id, String(message || "").slice(0, 400), new Date().toISOString());
}

export async function logAiDecision(db, user, helper, suggestionExcerpt, action) {
  await db.prepare(`INSERT INTO ai_decision_log (id, user_id, organisation_id, helper, suggestion_excerpt, action, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    newId(), user.id, user.organisation_id || "", helper, String(suggestionExcerpt || "").slice(0, 500), action, new Date().toISOString()
  );
}

export async function approvedKnowledgeSnippets(db, limit = 5) {
  const rows = await db.prepare(`SELECT question, answer FROM ai_knowledge_entries
    WHERE status = 'approved' AND active = 1 AND undone = 0 ORDER BY reviewed_at DESC LIMIT ?`).all(limit);
  return rows.map(row => `Q: ${row.question.slice(0, 120)} A: ${row.answer.slice(0, 200)}`);
}

export async function matchApprovedKnowledge(db, message) {
  const words = String(message || "").toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 3).slice(0, 6);
  if (!words.length) return null;
  const rows = await db.prepare(`SELECT question, answer FROM ai_knowledge_entries
    WHERE status = 'approved' AND active = 1 AND undone = 0`).all();
  let best = null;
  let bestScore = 0;
  for (const row of rows) {
    const hay = (row.question + " " + row.answer).toLowerCase();
    const score = words.reduce((sum, word) => sum + (hay.includes(word) ? 1 : 0), 0);
    if (score > bestScore) {
      bestScore = score;
      best = row;
    }
  }
  return bestScore >= 2 ? best : null;
}

export const REGRESSION_CASES = [
  { query: "essential safety measures part 15 building regulations", expectSourceIds: ["esm-part-15"] },
  { query: "owners corporation act common property", expectSourceIds: ["oc-act"] },
  { query: "Fences Act dividing fence boundary Victoria homes", expectSourceIds: ["fences"] },
  { query: "residential tenancy rent Victoria", expectSourceIds: ["rta"] }
];

export async function runRegressionSuite(db) {
  await ensureSources(db);
  const failures = [];
  for (const item of REGRESSION_CASES) {
    const sources = await searchSources(db, item.query, "");
    const ids = sources.map(s => s.id);
    const ok = item.expectSourceIds.some(id => ids.includes(id));
    if (!ok) failures.push({ query: item.query, expected: item.expectSourceIds, got: ids });
  }
  const passed = failures.length === 0;
  const id = newId();
  const now = new Date().toISOString();
  await db.prepare(`INSERT INTO ai_regression_runs (id, ran_at, passed, total, failures_json)
    VALUES (?, ?, ?, ?, ?)`).run(id, now, passed ? 1 : 0, REGRESSION_CASES.length, JSON.stringify(failures));
  return { id, ranAt: now, passed, total: REGRESSION_CASES.length, failures };
}

async function fetchLinkHealth(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { method: "GET", redirect: "follow", signal: controller.signal, headers: { "user-agent": `${APP_NAME}-source-check/1.0` } });
    const body = await response.text();
    const hash = createHash("sha256").update(body.slice(0, 4000)).digest("hex");
    return { ok: response.ok, status: response.status, hash };
  } catch (err) {
    return { ok: false, status: 0, hash: "", error: String(err.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkRegulationSourceLinks(db, now = new Date()) {
  await ensureSources(db);
  const rows = await db.prepare("SELECT id, url, link_body_hash, title FROM regulation_sources").all();
  const today = melbourneDay(now);
  let flagged = 0;
  for (const row of rows) {
    const health = await fetchLinkHealth(row.url);
    const note = health.ok ? "" : `HTTP ${health.status || "failed"}${health.error ? ": " + health.error : ""}`;
    const changed = health.ok && row.link_body_hash && row.link_body_hash !== health.hash;
    await db.prepare(`UPDATE regulation_sources SET link_ok = ?, link_checked_at = ?, link_note = ?, link_body_hash = ?, link_changed = ?
      WHERE id = ?`).run(health.ok ? 1 : 0, today, note, health.hash || row.link_body_hash || "", changed ? 1 : 0, row.id);
    if (!health.ok || changed) flagged += 1;
  }
  return { checked: rows.length, flagged, day: today };
}

export async function ownerChloeReviewItems(db, sinceIso) {
  const since = sinceIso || new Date(Date.now() - 86400000).toISOString();
  const notHelpful = await db.prepare(`SELECT id, correction, message_excerpt, created_at FROM ai_feedback
    WHERE vote = 'down' AND created_at >= ? ORDER BY created_at DESC LIMIT 30`).all(since);
  const unanswered = await db.prepare(`SELECT id, message_redacted, created_at FROM chloe_unanswered
    WHERE resolved = 0 AND created_at >= ? ORDER BY created_at DESC LIMIT 20`).all(since);
  const sources = await db.prepare(`SELECT id, title, url, link_note, link_changed FROM regulation_sources
    WHERE link_ok = 0 OR link_changed = 1`).all();
  const readFails = await db.prepare(`SELECT ai_document_read_failures.id, contractor_documents.original_name, ai_document_read_failures.created_at
    FROM ai_document_read_failures
    JOIN contractor_documents ON contractor_documents.id = ai_document_read_failures.document_id
    WHERE ai_document_read_failures.resolved = 0 AND ai_document_read_failures.created_at >= ?
    ORDER BY ai_document_read_failures.created_at DESC LIMIT 20`).all(since);
  const pendingKnowledge = await db.prepare(`SELECT id, question, answer, created_at FROM ai_knowledge_entries
    WHERE status = 'pending' ORDER BY created_at DESC LIMIT 20`).all();
  return {
    since,
    notHelpful: notHelpful.map(row => ({
      id: row.id,
      kind: "feedback",
      summary: row.correction || row.message_excerpt || "Not helpful (no detail)",
      createdAt: row.created_at
    })),
    unanswered: unanswered.map(row => ({
      id: row.id,
      kind: "unanswered",
      summary: row.message_redacted,
      createdAt: row.created_at
    })),
    brokenSources: sources.map(row => ({
      id: row.id,
      kind: "source",
      summary: `${row.title}: ${row.link_note || (row.link_changed ? "Page content changed" : "Link problem")} (${row.url})`,
      createdAt: ""
    })),
    documentReadFailures: readFails.map(row => ({
      id: row.id,
      kind: "document_read",
      summary: `Could not read: ${row.original_name}`,
      createdAt: row.created_at
    })),
    pendingKnowledge: pendingKnowledge.map(row => ({
      id: row.id,
      kind: "knowledge",
      summary: row.question,
      detail: row.answer,
      createdAt: row.created_at
    }))
  };
}

export async function spendBreakdown(db, month) {
  const byDay = await db.prepare(`SELECT substr(created_at, 1, 10) AS day, COALESCE(SUM(cost_cents), 0) AS cents
    FROM ai_uses WHERE month = ? AND demo = 0 GROUP BY day ORDER BY day`).all(month);
  const byFeature = await db.prepare(`SELECT helper, COALESCE(SUM(cost_cents), 0) AS cents
    FROM ai_uses WHERE month = ? AND demo = 0 GROUP BY helper ORDER BY cents DESC`).all(month);
  return { month, byDay, byFeature };
}

export function regulationAnswerFooter(sources) {
  const lines = [`Jurisdiction: ${JURISDICTION}`, "General information only, not legal advice."];
  for (const source of sources) {
    lines.push(`Source: ${source.title} — ${source.url} (last checked ${source.lastChecked || source.last_checked})`);
  }
  return lines.join("\n");
}

export async function notifyOwnersDailyChloeReview(db, mail, config, now = new Date()) {
  const day = melbourneDay(now);
  const sent = await db.prepare("SELECT 1 AS ok FROM chloe_review_digest WHERE day = ?").get(day);
  if (sent) return 0;
  const items = await ownerChloeReviewItems(db, new Date(now.getTime() - 86400000).toISOString());
  const count = items.notHelpful.length + items.unanswered.length + items.brokenSources.length + items.documentReadFailures.length + items.pendingKnowledge.length;
  if (count > 0) {
    const owners = await platformOwners(db);
    const text = `${count} Chloe review item${count === 1 ? "" : "s"} need your attention (feedback, sources, documents, or knowledge). Open Back office → Chloe review.`;
    for (const owner of owners) {
      await deliverNotice(db, mail, config, { userId: owner.id, email: owner.email, event: "chloe_review", subject: "Chloe daily review list", text }, now);
    }
  }
  await db.prepare("INSERT INTO chloe_review_digest (day, item_count, created_at) VALUES (?, ?, ?)").run(day, count, now.toISOString());
  return count;
}

export async function runWeeklyRegressionIfDue(db, mail, config, now = new Date()) {
  const dayName = new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Melbourne", weekday: "short" }).format(now);
  if (dayName !== "Sun") return null;
  const week = melbourneDay(now).slice(0, 7);
  const ran = await db.prepare("SELECT id FROM ai_regression_runs WHERE substr(ran_at, 1, 7) = ? ORDER BY ran_at DESC LIMIT 1").get(week);
  if (ran) return null;
  const result = await runRegressionSuite(db);
  if (!result.passed) {
    const owners = await platformOwners(db);
    const text = `Chloe weekly source test failed (${result.failures.length} of ${result.total}). Open Back office → Chloe review before approving knowledge changes.`;
    for (const owner of owners) {
      await deliverNotice(db, mail, config, { userId: owner.id, email: owner.email, event: "chloe_regression", subject: "Chloe weekly test needs attention", text }, now);
    }
  }
  return result;
}

export async function runChloeGovernanceTimers(db, mail, config, settings, now = new Date()) {
  const sources = await checkRegulationSourceLinks(db, now);
  const review = await notifyOwnersDailyChloeReview(db, mail, config, now);
  const regression = await runWeeklyRegressionIfDue(db, mail, config, now);
  await processPlatformSpendAlerts(db, mail, config, settings, now);
  return { sources, review, regression };
}

export function registerChloeGovernanceRoutes(app, { db, config, mail, sendError, requireUser, requireJson }) {
  const guard = (req, res) => {
    if (req.user.role !== "platform_owner") {
      sendError(res, 403, "Only the platform owner can open this.");
      return false;
    }
    return true;
  };

  app.get("/api/owner/chloe/review", requireUser, async (req, res) => {
    if (!guard(req, res)) return;
    const since = String(req.query.since || "");
    res.json(await ownerChloeReviewItems(db, /^\d{4}-\d{2}-\d{2}/.test(since) ? since : undefined));
  });

  app.get("/api/owner/chloe/knowledge", requireUser, async (req, res) => {
    if (!guard(req, res)) return;
    const rows = await db.prepare(`SELECT id, question, answer, status, created_at, reviewed_at, active, undone
      FROM ai_knowledge_entries ORDER BY created_at DESC LIMIT 100`).all();
    res.json({ entries: rows });
  });

  app.post("/api/owner/chloe/knowledge", requireJson, requireUser, async (req, res) => {
    if (!guard(req, res)) return;
    const question = String(req.body?.question || "").trim().slice(0, 300);
    const answer = String(req.body?.answer || "").trim().slice(0, 2000);
    if (question.length < 5 || answer.length < 10) return sendError(res, 400, "Add a question and an approved answer.");
    const id = newId();
    const now = new Date().toISOString();
    await db.prepare(`INSERT INTO ai_knowledge_entries (id, question, answer, status, feedback_id, created_at, reviewed_at, reviewed_by, active, undone)
      VALUES (?, ?, ?, 'approved', '', ?, ?, ?, 1, 0)`).run(id, question, answer, now, now, req.user.id);
    await db.prepare(`INSERT INTO ai_knowledge_change_log (id, entry_id, action, snapshot_question, snapshot_answer, actor_id, created_at)
      VALUES (?, ?, 'approve', ?, ?, ?, ?)`).run(newId(), id, question, answer, req.user.id, now);
    res.status(201).json({ id });
  });

  app.post("/api/owner/chloe/knowledge/:id/approve", requireJson, requireUser, async (req, res) => {
    if (!guard(req, res)) return;
    const row = await db.prepare("SELECT * FROM ai_knowledge_entries WHERE id = ?").get(req.params.id);
    if (!row) return sendError(res, 404, "That entry was not found.");
    const answer = String(req.body?.answer || row.answer).trim().slice(0, 2000);
    const question = String(req.body?.question || row.question).trim().slice(0, 300);
    const now = new Date().toISOString();
    await db.prepare(`UPDATE ai_knowledge_entries SET status = 'approved', answer = ?, question = ?, reviewed_at = ?, reviewed_by = ?, active = 1, undone = 0 WHERE id = ?`)
      .run(answer, question, now, req.user.id, row.id);
    await db.prepare(`INSERT INTO ai_knowledge_change_log (id, entry_id, action, snapshot_question, snapshot_answer, actor_id, created_at)
      VALUES (?, ?, 'approve', ?, ?, ?, ?)`).run(newId(), row.id, question, answer, req.user.id, now);
    if (req.body?.feedbackId) {
      await db.prepare("UPDATE chloe_unanswered SET resolved = 1 WHERE id = ?").run(String(req.body.feedbackId));
    }
    res.json({ approved: true });
  });

  app.post("/api/owner/chloe/knowledge/:id/reject", requireJson, requireUser, async (req, res) => {
    if (!guard(req, res)) return;
    const row = await db.prepare("SELECT id FROM ai_knowledge_entries WHERE id = ?").get(req.params.id);
    if (!row) return sendError(res, 404, "That entry was not found.");
    const now = new Date().toISOString();
    await db.prepare("UPDATE ai_knowledge_entries SET status = 'rejected', active = 0, reviewed_at = ?, reviewed_by = ? WHERE id = ?")
      .run(now, req.user.id, row.id);
    await db.prepare(`INSERT INTO ai_knowledge_change_log (id, entry_id, action, snapshot_question, snapshot_answer, actor_id, created_at)
      VALUES (?, ?, 'reject', '', '', ?, ?)`).run(newId(), row.id, req.user.id, now);
    res.json({ rejected: true });
  });

  app.post("/api/owner/chloe/knowledge/:id/undo", requireJson, requireUser, async (req, res) => {
    if (!guard(req, res)) return;
    const row = await db.prepare("SELECT * FROM ai_knowledge_entries WHERE id = ?").get(req.params.id);
    if (!row) return sendError(res, 404, "That entry was not found.");
    const now = new Date().toISOString();
    await db.prepare("UPDATE ai_knowledge_entries SET active = 0, undone = 1, status = 'rejected', reviewed_at = ?, reviewed_by = ? WHERE id = ?")
      .run(now, req.user.id, row.id);
    await db.prepare(`INSERT INTO ai_knowledge_change_log (id, entry_id, action, snapshot_question, snapshot_answer, actor_id, created_at, undone_at)
      VALUES (?, ?, 'undo', ?, ?, ?, ?, ?)`).run(newId(), row.id, row.question, row.answer, req.user.id, now, now);
    res.json({ undone: true });
  });

  app.post("/api/owner/chloe/regression/run", requireJson, requireUser, async (req, res) => {
    if (!guard(req, res)) return;
    res.json(await runRegressionSuite(db));
  });

  app.get("/api/owner/ai/spend", requireUser, async (req, res) => {
    if (!guard(req, res)) return;
    const month = String(req.query.month || monthKey());
    const settings = await import("./payments.js").then(m => m.moneySettings(db, config));
    const status = await platformAiStatus(db, settings);
    res.json({ ...status, ...(await spendBreakdown(db, month)) });
  });

  app.patch("/api/owner/ai/cap", requireJson, requireUser, async (req, res) => {
    if (!guard(req, res)) return;
    const capCents = Math.round(Number(req.body?.capCents));
    if (!Number.isFinite(capCents) || capCents < 1000) return sendError(res, 400, "Set a monthly budget of at least A$10.");
    await db.prepare("UPDATE platform_settings SET platform_ai_cap_cents = ? WHERE id = 'main'").run(capCents);
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "owner.ai_cap_set", subjectType: "settings", subjectId: "platform-ai", detail: { capCents } });
    const settings = await import("./payments.js").then(m => m.moneySettings(db, config));
    res.json(await platformAiStatus(db, settings));
  });

  app.patch("/api/owner/ai/fair-use", requireJson, requireUser, async (req, res) => {
    if (!guard(req, res)) return;
    const enabled = req.body?.enabled === true;
    let orgCap = req.body?.orgCapCents != null ? Math.round(Number(req.body.orgCapCents)) : null;
    if (enabled && orgCap != null && (!Number.isFinite(orgCap) || orgCap < 0)) return sendError(res, 400, "Fair-use cap must be zero or higher.");
    await db.prepare("UPDATE platform_settings SET org_ai_fair_use_enabled = ?, org_ai_fair_use_cap_cents = COALESCE(?, org_ai_fair_use_cap_cents) WHERE id = 'main'")
      .run(enabled ? 1 : 0, orgCap);
    res.json({ orgAiFairUseEnabled: enabled, orgAiFairUseCapCents: orgCap });
  });

  app.post("/api/ai/decision", requireJson, requireUser, async (req, res) => {
    const action = ["copy", "use_prefill", "dismiss"].includes(req.body?.action) ? req.body.action : "";
    if (!action) return sendError(res, 400, "Say what you did with the draft.");
    await logAiDecision(db, req.user, String(req.body?.helper || "chloe"), req.body?.excerpt || "", action);
    res.status(201).json({ ok: true });
  });
}