import express from "express";
import fs from "node:fs";
import { createHash, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase, audit } from "./db.js";
import { openPostgres } from "./pg-sync.js";
import { applyTemplate, createMailer } from "./mail.js";
import { hashPassword, verifyPassword, passwordProblem, dummyPasswordHash, isScryptHash } from "./passwords.js";
import { rateLimitHit } from "./rate-limit.js";
import { MAX_UPLOAD_JSON_BYTES } from "./upload-limits.js";
import {
  abnOk, clearSessionCookie, emailOk, hashToken, mobileOk, newId, newToken,
  normalEmail, publicUser, readCookie, sessionCookie
} from "./ids.js";
import { registerBuildingRoutes } from "./buildings.js";
import { registerJobRoutes } from "./jobs.js";
import { registerEvidenceRoutes } from "./evidence.js";
import { handleStripeWebhook, ensureMoneySettings, moneySettings, cleanDesignTheme, registerPaymentRoutes } from "./payments.js";
import { registerDocumentRoutes } from "./documents.js";
import { registerJobPaperRoutes } from "./job-papers.js";
import { registerPaymentRequestRoutes } from "./payment-requests.js";
import { registerNotifyRoutes } from "./notify.js";
import { registerMapPinRoutes } from "./map-pins.js";
import { registerReportPackRoutes } from "./reports-pack.js";
import { registerQrRoutes } from "./qr.js";
import { registerAssistantRoutes } from "./assistant.js";
import { cleanAssistantName, registerChloeRoutes } from "./chloe.js";
import { registerChloeGovernanceRoutes } from "./chloe-governance.js";
import { registerOwnerOffice } from "./owner-office.js";
import { registerNeedsYouRoutes } from "./needs-you.js";
import { registerBudgetCodeRoutes } from "./budget-codes.js";
import { registerBuildingLocationRoutes } from "./building-locations.js";
import { registerAssetRoutes } from "./assets.js";
import { registerMaintenancePlanRoutes } from "./maintenance-plans.js";
import {
  completeInvitationAfterRegister,
  contractorCommissionPercent,
  registerContractorRelationshipRoutes
} from "./contractor-relationships.js";
import { canUseAssetRegister } from "./assets-access.js";
import { minCoverMillions } from "./documents.js";
import { sanitizeTradeLicenceRules, tradeLicenceSettingsList } from "./trade-licence.js";
import { DEMO_OWNER, ownerSetupProblem, seedDemo } from "./demo-seed.js";
import { catchUpMaintenance, runDueTimers } from "./maintenance.js";
import { registerAdminRoutes } from "./admin.js";
import { registerSupportRoutes } from "./support.js";
import { registerOwnerDashboardRoutes } from "./owner-dashboard.js";
import { registerPropertyApprovalRoutes } from "./property-approvals.js";
import { registerOwnerApprovalLinkRoutes } from "./owner-approval-links.js";
import { mapTiles } from "./config.js";
import {
  appBranding,
  resetPasswordSubject,
  resetPasswordText,
  verifyEmailSubject,
  verifyEmailText
} from "./branding.js";

const here = path.dirname(fileURLToPath(import.meta.url));

function calendarDate(value) {
  const text = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return "";
  const [year, month, day] = text.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return "";
  if (year < 2020 || year > 2100) return "";
  return text;
}

function melbourneToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function deviceLabel(agent) {
  const text = String(agent || "");
  let browser = "Browser";
  if (/Edg\//.test(text)) browser = "Edge";
  else if (/Chrome\//.test(text)) browser = "Chrome";
  else if (/Firefox\//.test(text)) browser = "Firefox";
  else if (/Safari\//.test(text) && !/Chrome\//.test(text)) browser = "Safari";
  let computer = "computer";
  if (/iPhone|iPad/.test(text)) computer = "iPhone or iPad";
  else if (/Android/.test(text)) computer = "Android";
  else if (/Windows/.test(text)) computer = "Windows";
  else if (/Mac OS/.test(text)) computer = "Mac";
  else if (/Linux/.test(text)) computer = "Linux";
  return browser + " on " + computer;
}

function storedPreferences(raw) {
  let parsed = {};
  try { parsed = JSON.parse(raw || "{}"); } catch { parsed = {}; }
  if (!parsed || typeof parsed !== "object" || !Number.isInteger(Number(parsed.calYear))) return null;
  const noteDay = parsed.noteDay ? calendarDate(parsed.noteDay) : "";
  return {
    buildingId: String(parsed.buildingId || ""),
    calYear: Number(parsed.calYear),
    calMonth: Number(parsed.calMonth),
    noteYear: Number(parsed.noteYear),
    noteMonth: Number(parsed.noteMonth),
    noteDay
  };
}

const ROLE_WORLD = {
  building_manager: "common",
  oc_manager: "common",
  property_manager: "private",
  contractor: "contractor",
  platform_owner: "platform"
};

export async function createApp(config) {
  const db = config.databaseUrl ? await openPostgres(config.databaseUrl) : await openDatabase(config.databasePath);
  const mail = createMailer(config);
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.post("/api/stripe/webhook", express.raw({ type: "*/*", limit: "1mb" }), async (req, res) => {
    await handleStripeWebhook(req, res, { db, config: { ...config, mail }, mail });
  });
  app.use((req, res, next) => {
    const upload = req.method === "POST" && (
      req.path === "/api/public/reports" || req.path === "/api/documents" ||
      req.path.endsWith("/evidence") || req.path.endsWith("/invoice-file")
    );
    return express.json({ limit: upload ? MAX_UPLOAD_JSON_BYTES : "1mb" })(req, res, next);
  });
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", contentPolicy(config));
    next();
  });

  function sendError(res, status, error) {
    res.status(status).json({ error });
  }

  async function userById(id) {
    return await db.prepare(`SELECT users.*, organisations.world AS world, organisations.name AS organisation_name
      FROM users JOIN organisations ON organisations.id = users.organisation_id
      WHERE users.id = ?`).get(id);
  }

  async function userByEmail(email) {
    return await db.prepare(`SELECT users.*, organisations.world AS world, organisations.name AS organisation_name
      FROM users JOIN organisations ON organisations.id = users.organisation_id
      WHERE users.email = ?`).get(normalEmail(email));
  }

  async function sessionUser(req) {
    const token = readCookie(req, "strata_session");
    if (!token) return null;
    const row = await db.prepare(`SELECT sessions.user_id, sessions.expires_at FROM sessions WHERE token_hash = ?`).get(hashToken(token));
    if (!row) return null;
    if (row.expires_at < new Date().toISOString()) {
      await db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
      return null;
    }
    await db.prepare("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?").run(new Date().toISOString(), hashToken(token));
    const user = await userById(row.user_id);
    if (!user || !user.email_verified_at || user.suspended) return null;
    return user;
  }

  async function currentUser(req) {
    const user = await sessionUser(req);
    if (!user) return null;
    const viewId = readCookie(req, "strata_view");
    if (viewId && user.role === "platform_owner" && !String(req.path || "").startsWith("/api/admin")) {
      const target = await userById(viewId);
      if (target && !target.suspended && target.role !== "platform_owner") {
        return { ...target, viewOnly: true, actorId: user.id };
      }
    }
    return user;
  }

  async function requireUser(req, res, next) {
    const user = await currentUser(req);
    if (!user) return sendError(res, 401, "Sign in to continue.");
    req.user = user;
    if (user.viewOnly && req.method !== "GET" && req.method !== "HEAD" && req.path !== "/api/logout") {
      return sendError(res, 403, "You are viewing this account. This view cannot change anything.");
    }
    next();
  }

  function requireJson(req, res, next) {
    const header = req.get("x-requested-with") || "";
    const type = req.get("content-type") || "";
    if (header !== "StrataApp" || !type.includes("application/json")) {
      return sendError(res, 400, "The request was not accepted.");
    }
    next();
  }

  async function issueSession(req, res, user, keep) {
    const token = newToken();
    const tokenHash = hashToken(token);
    const hours = keep ? 24 * 30 : 12;
    const expires = new Date(Date.now() + hours * 3600 * 1000).toISOString();
    const now = new Date().toISOString();
    await db.prepare(`INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, label, last_seen_at, keep_signed_in)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(newId(), user.id, tokenHash, expires, now, deviceLabel(req.get("user-agent")), now, keep ? 1 : 0);
    await pruneSessions(db, user.id, tokenHash);
    res.setHeader("Set-Cookie", sessionCookie(token, { keep, secure: config.cookieSecure }));
  }

  async function pruneSessions(dbConn, userId, keepHash) {
    const rows = await dbConn.prepare("SELECT id, token_hash FROM sessions WHERE user_id = ? ORDER BY created_at DESC").all(userId);
    const drop = rows.filter(row => row.token_hash !== keepHash).slice(24);
    for (const row of drop) {
      await dbConn.prepare("DELETE FROM sessions WHERE id = ?").run(row.id);
    }
  }

  async function deviceList(req, user) {
    const current = hashToken(readCookie(req, "strata_session"));
    return (await db.prepare(`SELECT id, token_hash, label, created_at, last_seen_at, expires_at, keep_signed_in
      FROM sessions WHERE user_id = ? ORDER BY created_at`).all(user.id)).map(row => ({
      id: row.id,
      label: row.label || "This browser",
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at || row.created_at,
      expiresAt: row.expires_at,
      keep: row.keep_signed_in === 1,
      current: row.token_hash === current
    }));
  }

  async function sendToken(user, purpose) {
    const token = newToken();
    const hours = purpose === "verify" ? 24 : 1;
    const expires = new Date(Date.now() + hours * 3600 * 1000).toISOString();
    await db.prepare(`INSERT INTO email_tokens (id, user_id, purpose, token_hash, expires_at, used_at, created_at)
      VALUES (?, ?, ?, ?, ?, NULL, ?)`).run(newId(), user.id, purpose, hashToken(token), expires, new Date().toISOString());
    const link = purpose === "verify"
      ? `${config.publicBaseUrl}/api/verify-email?token=${encodeURIComponent(token)}`
      : `${config.publicBaseUrl}/reset?token=${encodeURIComponent(token)}`;
    const fallbackSubject = purpose === "verify" ? verifyEmailSubject() : resetPasswordSubject();
    const fallbackText = purpose === "verify" ? verifyEmailText(link) : resetPasswordText(link);
    const note = await applyTemplate(db, purpose === "verify" ? "verify" : "reset", fallbackSubject, fallbackText, { link, name: user.name });
    const delivery = await mail.send({ to: user.email, subject: note.subject, text: note.text });
    return { ...delivery, link };
  }

  app.get("/api/health", async (_req, res) => {
    const settings = await moneySettings(db, config);
    res.json({
      ok: true,
      service: "strata-app",
      demo: !!config.demoMode,
      designTheme: settings.designTheme,
      minCoverMillions: minCoverMillions(settings),
      realIdEnabled: !!(await db.prepare("SELECT real_id_enabled FROM platform_settings WHERE id = 'main'").get())?.real_id_enabled,
      ...appBranding()
    });
  });

  app.get("/api/map-tiles", (_req, res) => {
    res.json(mapTiles(config));
  });

  app.post("/api/register", requireJson, async (req, res) => {
    const ip = clientIp(req);
    const limited = await rateLimitHit(db, "register", ip, { max: 20, lockMs: 15 * 60 * 1000 });
    if (limited.blocked) return sendError(res, 429, limited.message);
    const body = req.body || {};
    const kind = body.kind === "contractor" ? "contractor" : body.kind === "manager" ? "manager" : "";
    if (!kind) return sendError(res, 400, "Choose manager or contractor.");
    let role = kind === "contractor" ? "contractor" : body.role;
    if (!ROLE_WORLD[role] || role === "platform_owner") return sendError(res, 400, "Choose a role. An account is one role.");
    const email = normalEmail(body.email);
    const name = String(body.name || "").trim();
    const mobile = String(body.mobile || "").trim();
    const business = String(body.businessName || "").trim();
    if (!name || name.length < 2) return sendError(res, 400, "Add your full name.");
    if (!emailOk(email)) return sendError(res, 400, "Add a valid email address.");
    if (!mobileOk(mobile)) return sendError(res, 400, "Add a mobile number.");
    if (kind === "contractor" && business.length < 2) return sendError(res, 400, "Add the business name.");
    if (!body.agree) return sendError(res, 400, "Agree to the terms and the privacy summary to create an account.");
    const passwordError = passwordProblem(body.password, email);
    if (passwordError) return sendError(res, 400, passwordError);
    if (body.password !== body.confirm) return sendError(res, 400, "The two passwords do not match.");
    const existingUser = await userByEmail(email);
    const inviteToken = String(body.inviteToken || "");
    if (existingUser) {
      if (inviteToken && kind === "contractor" && existingUser.role === "contractor") {
        return sendError(res, 400, "That email already has a contractor account. Sign in and open your invitation link again.");
      }
      return sendError(res, 400, "An account with that email already exists.");
    }
    const orgId = newId();
    const userId = newId();
    const now = new Date().toISOString();
    const orgName = business || name;
    const passwordHash = await hashPassword(body.password);
    await db.exec("BEGIN");
    try {
      await db.prepare("INSERT INTO organisations (id, name, world, created_at) VALUES (?, ?, ?, ?)").run(orgId, orgName, ROLE_WORLD[role], now);
      await db.prepare(`INSERT INTO users (id, organisation_id, email, password_hash, role, name, mobile, business_name, abn, payment_method, consent, email_verified_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', '', 0, NULL, ?)`).run(userId, orgId, email, passwordHash, role, name, mobile, business, now);
      await audit(db, { actorId: userId, organisationId: orgId, action: "account.registered", subjectType: "user", subjectId: userId, detail: { role } });
      await db.exec("COMMIT");
    } catch (err) {
      await db.exec("ROLLBACK");
      throw err;
    }
    if (kind === "contractor") await completeInvitationAfterRegister(db, inviteToken, userId, email);
    const delivery = await sendToken(await userById(userId), "verify");
    res.status(201).json({
      ok: true,
      email,
      emailSent: delivery.sent,
      devLink: !delivery.sent && (config.devMailbox || config.demoMode) ? delivery.link : "",
      message: delivery.sent
        ? "Check your email and open the confirmation link, then sign in."
        : "Email is not connected yet, so the confirmation link is shown here. Open it, then sign in."
    });
  });

  app.get("/api/verify-email", async (req, res) => {
    const token = String(req.query.token || "");
    const row = await db.prepare("SELECT * FROM email_tokens WHERE token_hash = ? AND purpose = 'verify'").get(hashToken(token));
    const fail = () => res.redirect(302, "/?verify=invalid");
    if (!row || row.used_at || row.expires_at < new Date().toISOString()) return fail();
    const now = new Date().toISOString();
    await db.prepare("UPDATE email_tokens SET used_at = ? WHERE id = ?").run(now, row.id);
    await db.prepare("UPDATE users SET email_verified_at = ? WHERE id = ? AND email_verified_at IS NULL").run(now, row.user_id);
    const user = await userById(row.user_id);
    await audit(db, { actorId: user.id, organisationId: user.organisation_id, action: "account.email_verified", subjectType: "user", subjectId: user.id, detail: {} });
    res.redirect(302, "/?verified=1");
  });

  app.post("/api/resend-verification", requireJson, async (req, res) => {
    const limited = await rateLimitHit(db, "resend-verify", clientIp(req), { max: 10, lockMs: 15 * 60 * 1000 });
    if (limited.blocked) return sendError(res, 429, limited.message);
    const email = normalEmail(req.body?.email);
    const user = emailOk(email) ? await userByEmail(email) : null;
    let devLink = "";
    if (user && !user.email_verified_at) {
      const delivery = await sendToken(user, "verify");
      if (!delivery.sent && (config.devMailbox || config.demoMode)) devLink = delivery.link;
    }
    res.json({
      ok: true,
      devLink,
      message: devLink
        ? "Email is not connected, so the confirmation link is shown here."
        : "If that account is waiting to be confirmed, a new link is on its way."
    });
  });

  app.post("/api/login", requireJson, async (req, res) => {
    const email = normalEmail(req.body?.email);
    const password = String(req.body?.password || "");
    const keep = req.body?.keep !== false;
    const same = "The email or password is not right.";
    const ip = clientIp(req);
    const nowIso = new Date().toISOString();
    const emailKey = email || "unknown";
    const network = await db.prepare("SELECT * FROM login_attempts WHERE email = '*' AND ip = ?").get(ip);
    if (network?.locked_until && network.locked_until > nowIso) {
      return sendError(res, 429, "Too many sign-in attempts from this network. Wait a minute and try again.");
    }
    const attempt = await db.prepare("SELECT * FROM login_attempts WHERE email = ? AND ip = ?").get(emailKey, ip) || { failures: 0, locked_until: null };
    if (attempt.locked_until && attempt.locked_until > nowIso) {
      return sendError(res, 429, "That sign-in is paused for a minute. Try again then.");
    }
    const user = email ? await userByEmail(email) : null;
    if (user && !isScryptHash(user.password_hash)) {
      await audit(db, { actorId: user.id, organisationId: user.organisation_id, action: "account.login_blocked", subjectType: "user", subjectId: user.id, detail: { reason: "invalid_password_storage" } });
      return sendError(res, 401, same);
    }
    const hash = user ? user.password_hash : await dummyPasswordHash();
    const match = await verifyPassword(password, hash);
    if (!user || !match) {
      const failures = Number(attempt.failures || 0) + 1;
      const locked = failures >= 5 ? new Date(Date.now() + 60 * 1000).toISOString() : null;
      await db.prepare(`INSERT INTO login_attempts (email, ip, failures, locked_until) VALUES (?, ?, ?, ?)
        ON CONFLICT(email, ip) DO UPDATE SET failures = excluded.failures, locked_until = excluded.locked_until`)
        .run(emailKey, ip, failures, locked);
      const ipFailures = Number(network?.failures || 0) + 1;
      const ipLocked = ipFailures >= 20 ? new Date(Date.now() + 60 * 1000).toISOString() : null;
      await db.prepare(`INSERT INTO login_attempts (email, ip, failures, locked_until) VALUES ('*', ?, ?, ?)
        ON CONFLICT(email, ip) DO UPDATE SET failures = excluded.failures, locked_until = excluded.locked_until`)
        .run(ip, ipFailures, ipLocked);
      if (ipLocked) return sendError(res, 429, "Too many sign-in attempts from this network. Wait a minute and try again.");
      if (locked) return sendError(res, 429, "That sign-in is paused for a minute. Try again then.");
      return sendError(res, 401, same);
    }
    if (!user.email_verified_at) return sendError(res, 403, "Confirm your email first. You can ask for the link again.");
    if (user.suspended) return sendError(res, 403, "This account is suspended.");
    await db.prepare("DELETE FROM login_attempts WHERE email = ? AND ip = ?").run(emailKey, ip);
    await issueSession(req, res, user, keep);
    await audit(db, { actorId: user.id, organisationId: user.organisation_id, action: "account.signed_in", subjectType: "user", subjectId: user.id, detail: {} });
    res.json({ user: publicUser(user) });
  });

  app.post("/api/logout", requireJson, async (req, res) => {
    const token = readCookie(req, "strata_session");
    if (token) await db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
    res.setHeader("Set-Cookie", clearSessionCookie(config.cookieSecure));
    res.json({ ok: true });
  });

  app.post("/api/forgot-password", requireJson, async (req, res) => {
    const limited = await rateLimitHit(db, "forgot-password", clientIp(req), { max: 10, lockMs: 15 * 60 * 1000 });
    if (limited.blocked) return sendError(res, 429, limited.message);
    const email = normalEmail(req.body?.email);
    const user = emailOk(email) ? await userByEmail(email) : null;
    if (user && user.email_verified_at) await sendToken(user, "reset");
    res.json({ ok: true, message: "If an account uses that email, a reset link is on its way." });
  });

  app.post("/api/reset-password", requireJson, async (req, res) => {
    const token = String(req.body?.token || "");
    const row = await db.prepare("SELECT * FROM email_tokens WHERE token_hash = ? AND purpose = 'reset'").get(hashToken(token));
    if (!row || row.used_at || row.expires_at < new Date().toISOString()) {
      return sendError(res, 400, "That reset link has expired. Ask for a new one.");
    }
    const user = await userById(row.user_id);
    const problem = passwordProblem(req.body?.password, user.email);
    if (problem) return sendError(res, 400, problem);
    if (req.body?.password !== req.body?.confirm) return sendError(res, 400, "The two passwords do not match.");
    const passwordHash = await hashPassword(req.body.password);
    const now = new Date().toISOString();
    await db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(passwordHash, user.id);
    await db.prepare("UPDATE email_tokens SET used_at = ? WHERE id = ?").run(now, row.id);
    await db.prepare("DELETE FROM sessions WHERE user_id = ?").run(user.id);
    await audit(db, { actorId: user.id, organisationId: user.organisation_id, action: "account.password_reset", subjectType: "user", subjectId: user.id, detail: {} });
    res.json({ ok: true, message: "Password updated. Sign in with the new password. The old one no longer works." });
  });

  app.get("/api/me", requireUser, async (req, res) => {
    const viewing = !!req.user.viewOnly;
    const settings = await moneySettings(db, config);
    const platformFeePercent = req.user.role === "contractor"
      ? await contractorCommissionPercent(db, req.user.id, settings)
      : null;
    res.json({
      user: { ...publicUser(req.user), viewingAs: viewing },
      banner: viewing
        ? `Viewing as ${req.user.name}. This view cannot change anything.`
        : bannerFor(req.user, config.demoMode),
      preferences: storedPreferences(req.user.preferences),
      devices: await deviceList(req, req.user),
      designTheme: settings.designTheme,
      minCoverMillions: minCoverMillions(settings),
      assetsEnabled: canUseAssetRegister(req.user, settings),
      assetsPropertyEnabled: settings.assetsEnabledProperty,
      platformFeePercent,
      platformGstOnFee: settings.gstOnFee
    });
  });

  app.get("/api/me/sessions", requireUser, async (req, res) => {
    res.json({ devices: await deviceList(req, req.user) });
  });

  app.post("/api/me/sessions/sign-out-all", requireJson, requireUser, async (req, res) => {
    await db.prepare("DELETE FROM sessions WHERE user_id = ?").run(req.user.id);
    res.setHeader("Set-Cookie", clearSessionCookie(config.cookieSecure));
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "account.signed_out_all", subjectType: "user", subjectId: req.user.id, detail: {} });
    res.json({ ok: true, message: "Signed out of every device." });
  });

  app.patch("/api/me/preferences", requireJson, requireUser, async (req, res) => {
    const body = req.body || {};
    const calYear = Number(body.calYear);
    const calMonth = Number(body.calMonth);
    const noteYear = Number(body.noteYear);
    const noteMonth = Number(body.noteMonth);
    const noteDay = body.noteDay ? calendarDate(body.noteDay) : "";
    if (!Number.isInteger(calYear) || calYear < 2020 || calYear > 2100) return sendError(res, 400, "Choose a calendar year.");
    if (!Number.isInteger(calMonth) || calMonth < 0 || calMonth > 11) return sendError(res, 400, "Choose a calendar month.");
    if (!Number.isInteger(noteYear) || noteYear < 2020 || noteYear > 2100) return sendError(res, 400, "Choose a notices year.");
    if (!Number.isInteger(noteMonth) || noteMonth < 0 || noteMonth > 11) return sendError(res, 400, "Choose a notices month.");
    if (body.noteDay && !noteDay) return sendError(res, 400, "Choose a real day.");
    const buildingId = String(body.buildingId || "").trim();
    if (buildingId) {
      const owned = await db.prepare(`SELECT buildings.id FROM buildings
        JOIN building_assignments ON building_assignments.building_id = buildings.id
        WHERE buildings.id = ? AND buildings.organisation_id = ? AND building_assignments.user_id = ?`)
        .get(buildingId, req.user.organisation_id, req.user.id);
      if (!owned) return sendError(res, 400, "That building is not on this account.");
    }
    let kept = {};
    try { kept = JSON.parse(req.user.preferences || "{}") || {}; } catch { kept = {}; }
    const preferences = {
      buildingId, calYear, calMonth, noteYear, noteMonth, noteDay,
      assistantName: kept.assistantName || "",
      assistantTone: kept.assistantTone || ""
    };
    await db.prepare("UPDATE users SET preferences = ? WHERE id = ?").run(JSON.stringify(preferences), req.user.id);
    res.json({ preferences });
  });

  app.patch("/api/me", requireJson, requireUser, async (req, res) => {
    const body = req.body || {};
    const user = req.user;
    if (body.role && body.role !== user.role) {
      const common = ["building_manager", "oc_manager"];
      if (!(common.includes(user.role) && common.includes(body.role))) {
        return sendError(res, 403, "An account keeps its role. Building manager and OC manager can switch with each other. A property manager or a contractor cannot.");
      }
    }
    const name = body.name != null ? String(body.name).trim() : user.name;
    const mobile = body.mobile != null ? String(body.mobile).trim() : user.mobile;
    const business = body.businessName != null ? String(body.businessName).trim() : user.business_name;
    const abn = body.abn != null ? String(body.abn).replace(/\s/g, "") : user.abn;
    const payment = body.payment != null ? String(body.payment) : user.payment_method;
    const consent = body.consent != null ? (body.consent ? 1 : 0) : user.consent;
    if (name.length < 2) return sendError(res, 400, "Add your full name.");
    if (mobile && !mobileOk(mobile)) return sendError(res, 400, "Add a mobile number.");
    if (abn && !abnOk(abn)) return sendError(res, 400, "That ABN does not pass the check digits. The register check is still to be connected.");
    if (payment && !["bank", "card"].includes(payment)) return sendError(res, 400, "Choose bank transfer or card.");
    const role = body.role && body.role !== user.role ? body.role : user.role;
    await db.prepare(`UPDATE users SET name = ?, mobile = ?, business_name = ?, abn = ?, payment_method = ?, consent = ?, role = ? WHERE id = ?`)
      .run(name, mobile, business, abn, payment, consent, role, user.id);
    if (business) await db.prepare("UPDATE organisations SET name = ? WHERE id = ?").run(business, user.organisation_id);
    await audit(db, { actorId: user.id, organisationId: user.organisation_id, action: "account.profile_updated", subjectType: "user", subjectId: user.id, detail: { roleChanged: role !== user.role } });
    res.json({ user: publicUser(await userById(user.id)), banner: bannerFor(await userById(user.id), config.demoMode) });
  });

  app.post("/api/change-password", requireJson, requireUser, async (req, res) => {
    const user = req.user;
    const match = await verifyPassword(String(req.body?.current || ""), user.password_hash);
    if (!match) return sendError(res, 400, "The current password is not right.");
    const problem = passwordProblem(req.body?.password, user.email);
    if (problem) return sendError(res, 400, problem);
    if (req.body?.password !== req.body?.confirm) return sendError(res, 400, "The two passwords do not match.");
    await db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(await hashPassword(req.body.password), user.id);
    const current = hashToken(readCookie(req, "strata_session"));
    if (current) {
      await db.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?").run(user.id, current);
    } else {
      await db.prepare("DELETE FROM sessions WHERE user_id = ?").run(user.id);
    }
    await audit(db, { actorId: user.id, organisationId: user.organisation_id, action: "account.password_changed", subjectType: "user", subjectId: user.id, detail: {} });
    res.json({ ok: true, message: "Password changed. The old password no longer works. Every other device was signed out." });
  });

  app.get("/api/me/export", requireUser, async (req, res) => {
    const notes = await db.prepare("SELECT id, body, author_name, notice_on, created_at FROM notes WHERE organisation_id = ? ORDER BY created_at").all(req.user.organisation_id);
    const privacy = await db.prepare("SELECT id, kind, detail, status, created_at FROM privacy_requests WHERE user_id = ?").all(req.user.id);
    res.json({
      exportedAt: new Date().toISOString(),
      profile: publicUser(req.user),
      notes,
      privacyRequests: privacy,
      note: "Passwords, session cookies and email links are not included. A solicitor still needs to confirm how long records are kept."
    });
  });

  app.post("/api/privacy-requests", requireJson, requireUser, async (req, res) => {
    const kind = String(req.body?.kind || "");
    if (!["copy", "correct", "delete", "other"].includes(kind)) return sendError(res, 400, "Choose what the request is for.");
    const id = newId();
    const now = new Date().toISOString();
    await db.prepare("INSERT INTO privacy_requests (id, user_id, kind, detail, status, created_at) VALUES (?, ?, ?, ?, 'Received', ?)")
      .run(id, req.user.id, kind, String(req.body?.detail || "").slice(0, 2000), now);
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "privacy.requested", subjectType: "privacy_request", subjectId: id, detail: { kind } });
    res.status(201).json({
      id,
      status: "Received",
      message: "The request is recorded. A reply is aimed for within 30 days. Some records must be kept. A solicitor must confirm that period."
    });
  });

  app.get("/api/notes", requireUser, async (req, res) => {
    const rows = await db.prepare("SELECT id, author_name, body, notice_on, created_at FROM notes WHERE organisation_id = ? ORDER BY created_at DESC").all(req.user.organisation_id);
    res.json({ notes: rows });
  });

  app.post("/api/notes", requireJson, requireUser, async (req, res) => {
    const body = String(req.body?.text || "").trim();
    if (!body) return sendError(res, 400, "Write a short note first.");
    if (body.length > 2000) return sendError(res, 400, "Keep the note under 2,000 characters.");
    const noticeOn = req.body?.date ? calendarDate(req.body.date) : melbourneToday();
    if (!noticeOn) return sendError(res, 400, "Choose a real day.");
    const id = newId();
    const now = new Date().toISOString();
    const author = req.user.name;
    await db.prepare("INSERT INTO notes (id, organisation_id, author_id, author_name, body, notice_on, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, req.user.organisation_id, req.user.id, author, body, noticeOn, now);
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "note.added", subjectType: "note", subjectId: id, detail: { noticeOn } });
    res.status(201).json({ note: { id, author_name: author, body, notice_on: noticeOn, created_at: now } });
  });

  registerBuildingRoutes(app, { db, config, sendError, requireUser, requireJson });
  await ensureMoneySettings(db, config);
  registerJobRoutes(app, { db, config, mail, sendError, requireUser, requireJson });
  registerNeedsYouRoutes(app, { db, config, sendError, requireUser });
  registerBudgetCodeRoutes(app, { db, sendError, requireUser, requireJson });
  registerBuildingLocationRoutes(app, { db, sendError, requireUser, requireJson });
  registerAssetRoutes(app, { db, config, sendError, requireUser, requireJson });
  registerMaintenancePlanRoutes(app, { db, config, mail, sendError, requireUser, requireJson });
  registerContractorRelationshipRoutes(app, { db, config, mail, sendError, requireUser, requireJson });
  registerSupportRoutes(app, { db, config, mail, sendError, requireUser, requireJson });
  registerOwnerDashboardRoutes(app, { db, config, sendError, requireUser });
  registerPropertyApprovalRoutes(app, { db, config, sendError, requireUser, requireJson });
  registerOwnerApprovalLinkRoutes(app, { db, config, mail, sendError, requireUser, requireJson });
  registerNotifyRoutes(app, { db, config, sendError, requireUser, requireJson });
  registerMapPinRoutes(app, { db, requireUser });
  registerReportPackRoutes(app, { db, config, mail, sendError, requireUser, requireJson });
  registerEvidenceRoutes(app, { db, config, mail, sendError, requireUser, requireJson });
  registerJobPaperRoutes(app, { db, config, sendError, requireUser, requireJson });
  registerPaymentRoutes(app, { db, config, sendError, requireUser, requireJson });
  registerPaymentRequestRoutes(app, { db, config, mail, sendError, requireUser, requireJson });
  registerDocumentRoutes(app, { db, config, mail, sendError, requireUser, requireJson });
  registerQrRoutes(app, { db, config, mail, sendError, requireUser, requireJson });
  await registerChloeRoutes(app, { db, config, mail, sendError, requireUser, requireJson });
  registerAssistantRoutes(app, { db, config, mail, sendError, requireUser, requireJson });
  registerChloeGovernanceRoutes(app, { db, config, mail, sendError, requireUser, requireJson });
  registerOwnerOffice(app, { db, config, mail, sendError, requireUser, requireJson, sendToken });
  registerAdminRoutes(app, { db, mail, config, sendError, requireJson, sendToken, sessionUser });
  mail.setRecorder(async (message) => {
    await db.prepare(`INSERT INTO mail_log (id, to_email, subject, body, status, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(newId(), message.to || "", message.subject || "", message.text || "", message.sent ? "sent" : "stored", message.error || "", message.at);
  });

  app.get("/api/owner/settings", requireUser, async (req, res) => {
    if (req.user.role !== "platform_owner") return sendError(res, 403, "Only the platform owner can open these settings.");
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "owner.settings_viewed", subjectType: "owner", subjectId: req.user.id, detail: {} });
    const settings = await moneySettings(db, config);
    res.json({
      feePercent: settings.commissionPercent,
      invitedFeePercent: settings.invitedCommissionPercent,
      gstOnFee: settings.gstOnFee,
      maxPayDays: settings.maxPayDays,
      reminderEveryDays: settings.reminderEveryDays,
      urgentFeeCents: settings.urgentFeeCents,
      apartmentFeeCents: settings.apartmentFeeCents,
      apartmentFeeEnabled: settings.apartmentFeeEnabled,
      apartmentFeeCharged: false,
      depositHours: settings.depositHours,
      urgentDepositHours: settings.urgentDepositHours,
      depositArrivalHours: settings.depositArrivalHours,
      aiCapCents: settings.aiCapCents,
      contractorAiCapCents: settings.contractorAiCapCents,
      ownerAiUncapped: true,
      assistantName: settings.assistantName,
      assistantGreeting: settings.assistantGreeting,
      assistantTone: settings.assistantTone,
      designTheme: settings.designTheme,
      minCoverCents: settings.minCoverCents,
      minCoverMillions: Math.round(Number(settings.minCoverCents || 500000000) / 100_000_000),
      tradeLicenceRules: settings.tradeLicenceRules,
      tradeLicenceTrades: tradeLicenceSettingsList(settings),
      assetsEnabledProperty: settings.assetsEnabledProperty,
      message: "These settings are stored for the platform owner only. The per-apartment fee is off, so nothing is charged. Managers and contractors cannot open this screen."
    });
  });

  app.patch("/api/owner/settings", requireJson, requireUser, async (req, res) => {
    if (req.user.role !== "platform_owner") return sendError(res, 403, "Only the platform owner can change these settings.");
    const current = await moneySettings(db, config);
    const commission = req.body?.commissionPercent == null ? current.commissionPercent : Number(req.body.commissionPercent);
    const invitedCommission = req.body?.invitedCommissionPercent == null ? current.invitedCommissionPercent : Number(req.body.invitedCommissionPercent);
    const urgent = req.body?.urgentFeeCents == null ? current.urgentFeeCents : Number(req.body.urgentFeeCents);
    const apartment = req.body?.apartmentFeeCents == null ? current.apartmentFeeCents : Number(req.body.apartmentFeeCents);
    const enabled = req.body?.apartmentFeeEnabled == null ? current.apartmentFeeEnabled : !!req.body.apartmentFeeEnabled;
    const depositHours = req.body?.depositHours == null ? current.depositHours : Number(req.body.depositHours);
    const urgentDepositHours = req.body?.urgentDepositHours == null ? current.urgentDepositHours : Number(req.body.urgentDepositHours);
    const depositArrivalHours = req.body?.depositArrivalHours == null ? current.depositArrivalHours : Number(req.body.depositArrivalHours);
    const aiCapCents = req.body?.aiCapCents == null ? current.aiCapCents : Number(req.body.aiCapCents);
    const contractorAiCapCents = req.body?.contractorAiCapCents == null ? current.contractorAiCapCents : Number(req.body.contractorAiCapCents);
    const minCoverCents = req.body?.minCoverCents == null ? current.minCoverCents : Number(req.body.minCoverCents);
    const assistantName = req.body?.assistantName == null ? current.assistantName : cleanAssistantName(req.body.assistantName);
    const assistantGreeting = req.body?.assistantGreeting == null ? current.assistantGreeting : String(req.body.assistantGreeting).slice(0, 180);
    const assistantTone = req.body?.assistantTone == null ? current.assistantTone : (req.body.assistantTone === "short" ? "short" : "friendly");
    const designTheme = cleanDesignTheme(req.body?.designTheme, current.designTheme);
    const gstOnFee = req.body?.gstOnFee == null ? current.gstOnFee : !!req.body.gstOnFee;
    const maxPayDays = req.body?.maxPayDays == null ? current.maxPayDays : Number(req.body.maxPayDays);
    const reminderEveryDays = req.body?.reminderEveryDays == null ? current.reminderEveryDays : Number(req.body.reminderEveryDays);
    const tradeLicenceRules = req.body?.tradeLicenceRules == null
      ? current.tradeLicenceRules
      : sanitizeTradeLicenceRules(req.body.tradeLicenceRules);
    const assetsEnabledProperty = req.body?.assetsEnabledProperty == null ? current.assetsEnabledProperty : !!req.body.assetsEnabledProperty;
    if (req.body?.assistantName != null && !assistantName) return sendError(res, 400, "The assistant name is 1 to 20 letters and spaces.");
    if (!Number.isInteger(commission) || commission < 0 || commission > 30) return sendError(res, 400, "Commission is a whole number from 0 to 30.");
    if (!Number.isInteger(invitedCommission) || invitedCommission < 0 || invitedCommission > 30) {
      return sendError(res, 400, "The invited-contractor fee is a whole number from 0 to 30.");
    }
    if (!Number.isInteger(urgent) || urgent < 0) return sendError(res, 400, "The urgent fee is a number of cents.");
    if (!Number.isInteger(apartment) || apartment < 0) return sendError(res, 400, "The apartment fee is a number of cents.");
    if (!Number.isInteger(depositHours) || depositHours < 1 || depositHours > 168) return sendError(res, 400, "The deposit time is a whole number of hours from 1 to 168.");
    if (!Number.isInteger(urgentDepositHours) || urgentDepositHours < 1 || urgentDepositHours > 168) return sendError(res, 400, "The urgent deposit time is a whole number of hours from 1 to 168.");
    if (!Number.isInteger(depositArrivalHours) || depositArrivalHours < 1 || depositArrivalHours > 168) return sendError(res, 400, "The deposit-on-arrival time is a whole number of hours from 1 to 168.");
    if (!Number.isInteger(aiCapCents) || aiCapCents < 0 || aiCapCents > 100000) return sendError(res, 400, "The manager allowance is a whole number of cents.");
    if (!Number.isInteger(contractorAiCapCents) || contractorAiCapCents < 0 || contractorAiCapCents > 100000) return sendError(res, 400, "The contractor allowance is a whole number of cents.");
    if (!Number.isInteger(minCoverCents) || minCoverCents < 500_000_000) {
      return sendError(res, 400, "Minimum public liability cover is at least $5 million.");
    }
    if (!Number.isInteger(maxPayDays) || maxPayDays < 1 || maxPayDays > 90) return sendError(res, 400, "The longest payment terms are a whole number of days from 1 to 90.");
    if (!Number.isInteger(reminderEveryDays) || reminderEveryDays < 1 || reminderEveryDays > 60) return sendError(res, 400, "The reminder gap is a whole number of days from 1 to 60.");
    await db.prepare(`UPDATE platform_settings SET commission_percent = ?, invited_commission_percent = ?, urgent_fee_cents = ?, apartment_fee_cents = ?, apartment_fee_enabled = ?, deposit_hours = ?, urgent_deposit_hours = ?, deposit_arrival_hours = ?, ai_cap_cents = ?, contractor_ai_cap_cents = ?, min_cover_cents = ?, assistant_name = ?, assistant_greeting = ?, assistant_tone = ?, design_theme = ?, gst_on_fee = ?, max_pay_days = ?, reminder_every_days = ?, trade_licence_rules = ?, assets_enabled_property = ? WHERE id = 'main'`)
      .run(commission, invitedCommission, urgent, apartment, enabled ? 1 : 0, depositHours, urgentDepositHours, depositArrivalHours, aiCapCents, contractorAiCapCents, minCoverCents, assistantName, assistantGreeting, assistantTone, designTheme, gstOnFee ? 1 : 0, maxPayDays, reminderEveryDays, JSON.stringify(tradeLicenceRules), assetsEnabledProperty ? 1 : 0);
    const saved = await moneySettings(db, config);
    if (req.body?.tradeLicenceRules != null) {
      await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "owner.trade_licence_rules", subjectType: "settings", subjectId: "main", detail: { tradeLicenceRules } });
    }
    if (req.body?.minCoverCents != null && minCoverCents !== current.minCoverCents) {
      await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "owner.min_cover", subjectType: "settings", subjectId: "main", detail: { minCoverCents, minCoverMillions: Math.round(minCoverCents / 100_000_000) } });
    }
    res.json({
      ...saved,
      minCoverMillions: Math.round(Number(saved.minCoverCents) / 100_000_000),
      tradeLicenceTrades: tradeLicenceSettingsList(saved),
      apartmentFeeCharged: false
    });
  });

  app.post("/api/cron/run", async (req, res) => {
    const provided = cronToken(req);
    if (!secretMatches(provided, config.cronSecret)) return sendError(res, 401, "The cron request was not accepted.");
    const due = await runDueTimers(db, mail, config);
    const result = await catchUpMaintenance(db, mail, config);
    res.json({ ok: true, due, days: result.days, runs: result.results.length });
  });

  app.use("/api", (req, res) => {
    sendError(res, 404, "That page is not available.");
  });

  const publicDir = path.join(here, "..", "public");
  app.get("/branding.js", (_req, res) => {
    res.type("application/javascript");
    res.send(`window.__STRATA_BRANDING=${JSON.stringify(appBranding())};`);
  });
  app.get("/sw.js", (_req, res) => {
    const raw = fs.readFileSync(path.join(publicDir, "sw.js"), "utf8");
    const name = JSON.stringify(appBranding().appName).slice(1, -1);
    res.type("application/javascript").send(raw.replaceAll("__APP_NAME__", name));
  });
  app.get(["/admin", "/admin/"], (_req, res) => {
    res.sendFile(path.join(publicDir, "admin", "index.html"));
  });
  app.get("/owner-approve", (_req, res) => {
    res.sendFile(path.join(publicDir, "owner-approve.html"));
  });
  app.use(express.static(publicDir, { index: "index.html", etag: false }));
  app.get("*", (req, res) => {
    if (req.path === "/api" || req.path.startsWith("/api/")) return sendError(res, 404, "That page is not available.");
    if (path.extname(req.path)) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    res.sendFile(path.join(publicDir, "index.html"));
  });
  app.use((err, req, res, next) => {
    if (err && (err.type === "entity.too.large" || err.status === 413)) {
      res.status(413).json({ error: "That upload is too large." });
      return;
    }
    next(err);
  });

  if (config.demoMode) {
    await seedDemo(db);
  } else {
    await ensureOwner(db, config);
  }
  app.locals.db = db;
  app.locals.mail = mail;
  return app;
}

function tileSources(url) {
  const raw = String(url || "");
  try {
    const sample = raw.replaceAll("{s}", "a").replaceAll("{z}", "1").replaceAll("{x}", "1").replaceAll("{y}", "1").replaceAll("{r}", "");
    const parsed = new URL(sample);
    const bare = parsed.host.replace(/^[a-d]\./, "");
    return "https://" + bare + " https://*." + bare;
  } catch {
    return "https://server.arcgisonline.com https://*.arcgisonline.com";
  }
}

function contentPolicy(config) {
  const tiles = tileSources(mapTiles(config).url);
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://unpkg.com",
    "style-src 'self' 'unsafe-inline' https://unpkg.com",
    "img-src 'self' data: blob: https://unpkg.com " + tiles,
    "font-src 'self'",
    "connect-src 'self' " + tiles,
    "worker-src 'self'",
    "frame-src 'none'",
    "base-uri 'self'",
    "form-action 'self'"
  ].join("; ");
}

function bannerFor(user, demoMode) {
  const demo = demoMode ? "Demo, test data only. Use Stripe test mode for payments. QR sheets cannot be printed. " : "";
  if (user.role === "contractor") {
    return demo + `Signed in as ${user.name}, contractor. Open jobs from other buildings are not loaded yet.`;
  }
  if (user.role === "platform_owner") {
    return demo + "Signed in as the platform owner. Buildings belong to manager accounts, not to this one.";
  }
  const place = user.role === "property_manager" ? "Properties" : "Buildings";
  const pay = demoMode ? "" : " Stripe is not taking payments yet.";
  return demo + `Signed in as ${user.name}, ${publicUser(user).roleLabel}. ${place} and jobs are stored for your organisation only.` + pay;
}

function clientIp(req) {
  const ip = String(req.ip || "").trim();
  return (ip || "local").slice(0, 64);
}

function cronToken(req) {
  const header = String(req.get("authorization") || "");
  if (header.toLowerCase().startsWith("bearer ")) return header.slice(7).trim();
  return String(req.get("x-cron-secret") || "");
}

function secretMatches(given, expected) {
  if (!given || !expected) return false;
  const left = createHash("sha256").update(String(given)).digest();
  const right = createHash("sha256").update(String(expected)).digest();
  return timingSafeEqual(left, right);
}

async function ensureOwner(db, config) {
  if (!config.demoMode && config.owner?.password === DEMO_OWNER.password) {
    throw new Error(ownerSetupProblem(config));
  }
  if (!config.owner.email || !config.owner.password) return;
  if (await db.prepare("SELECT id FROM users WHERE email = ?").get(config.owner.email)) return;
  const now = new Date().toISOString();
  const orgId = newId();
  const userId = newId();
  const passwordHash = await hashPassword(config.owner.password);
  await db.prepare("INSERT INTO organisations (id, name, world, created_at) VALUES (?, ?, 'platform', ?)").run(orgId, "Platform", now);
  await db.prepare(`INSERT INTO users (id, organisation_id, email, password_hash, role, name, mobile, business_name, abn, payment_method, consent, email_verified_at, created_at)
    VALUES (?, ?, ?, ?, 'platform_owner', ?, '', 'Platform', '', '', 0, ?, ?)`).run(userId, orgId, config.owner.email, passwordHash, config.owner.name, now, now);
  await audit(db, { actorId: userId, organisationId: orgId, action: "account.owner_created", subjectType: "user", subjectId: userId, detail: {} });
}
