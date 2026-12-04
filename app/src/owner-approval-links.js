import { audit } from "./db.js";
import { contractorVerification } from "./documents.js";
import { emailOk, hashToken, newId, newToken, normalEmail } from "./ids.js";
import { saveObject, readObject } from "./storage.js";
import { APP_NAME } from "./branding.js";
import { notifyUser } from "./notify-helpers.js";
import { equipmentPhotosForJob } from "./assets.js";

const PROPERTY_MANAGER = "property_manager";
const DEFAULT_EXPIRY_DAYS = 7;
const MAX_EXPIRY_DAYS = 30;
const MAX_SENDS_PER_DAY = 12;

async function assignedPrivateBuilding(db, user, buildingId) {
  return db.prepare(`SELECT buildings.* FROM buildings
    JOIN building_assignments ON building_assignments.building_id = buildings.id
    WHERE buildings.id = ? AND buildings.organisation_id = ? AND building_assignments.user_id = ?
      AND buildings.world = 'private'`).get(buildingId, user.organisation_id, user.id);
}

async function regionTimeZone(db, building) {
  const region = await db.prepare("SELECT time_zone FROM regions WHERE id = ?").get(building?.region_id || "AU-VIC");
  return region?.time_zone || "Australia/Melbourne";
}

export function formatInZone(iso, timeZone, options = {}) {
  const date = iso ? new Date(iso) : new Date();
  const fmt = new Intl.DateTimeFormat("en-AU", {
    timeZone,
    dateStyle: "medium",
    timeStyle: "short",
    ...options
  });
  const label = timeZone === "Australia/Melbourne" ? "Melbourne time" : timeZone.replace(/_/g, " ");
  return { text: fmt.format(date), label };
}

async function contractorPublicCard(db, config, contractorUserId) {
  const person = await db.prepare("SELECT * FROM users WHERE id = ?").get(contractorUserId);
  if (!person) return null;
  const status = await contractorVerification(db, person.id, config);
  return {
    name: person.name,
    businessName: person.business_name || "",
    verified: status.verified,
    badge: status.verified ? "Verified" : "Awaiting check",
    yearsInTrade: 0,
    description: person.business_name || ""
  };
}

export async function buildOwnerApprovalPreview(db, config, job, quote, building) {
  const contractor = await contractorPublicCard(db, config, quote.contractor_user_id);
  const payload = JSON.parse(job.payload || "{}");
  const timeZone = await regionTimeZone(db, building);
  const photos = [];
  try {
    const equipment = await equipmentPhotosForJob(db, { role: PROPERTY_MANAGER, organisation_id: job.organisation_id, id: job.created_by }, config, job);
    for (const row of equipment || []) {
      photos.push({ id: row.id, label: row.originalName || row.original_name || "Property photo" });
    }
  } catch {
    /* no equipment photos */
  }
  const start = formatInZone(`${quote.start_date}T${quote.start_time || "09:00"}:00`, timeZone);
  return {
    propertyName: building.name,
    suburb: building.suburb || "",
    jobTitle: job.title,
    area: job.area || "",
    instructions: job.instructions || "",
    tradeId: job.trade_id || "",
    photoCount: Number(payload.photos || 0),
    equipmentPhotos: photos,
    quote: {
      id: quote.id,
      amountCents: quote.price_cents,
      scope: JSON.parse(quote.scope || "[]"),
      note: quote.note || "",
      start: quote.start_date,
      time: quote.start_time || "",
      duration: quote.duration || "",
      startFormatted: start.text,
      timeZoneLabel: start.label
    },
    contractor,
    ownerName: building.owner_name || "",
    ownerEmail: building.owner_email || "",
    timeZone,
    expiresDefaultDays: DEFAULT_EXPIRY_DAYS
  };
}

async function pendingForQuote(db, quoteId) {
  return db.prepare(
    `SELECT * FROM owner_approval_link_requests WHERE quote_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1`
  ).get(quoteId);
}

function linkUrl(config, token) {
  return `${config.publicBaseUrl}/owner-approve?token=${encodeURIComponent(token)}`;
}

async function sendOwnerLinkEmail(mail, config, { to, ownerName, managerName, preview, token, expiresAt, timeZone }) {
  const expiry = formatInZone(expiresAt, timeZone);
  const amount = (preview.quote.amountCents / 100).toFixed(2);
  const text = [
    `Hello${ownerName ? " " + ownerName : ""},`,
    "",
    `${managerName} is asking for your approval on maintenance at ${preview.propertyName}.`,
    "",
    `Work: ${preview.jobTitle}`,
    preview.area ? `Area: ${preview.area}` : "",
    `Quoted amount: A$${amount}`,
    preview.contractor ? `Contractor: ${preview.contractor.name}${preview.contractor.verified ? " (Verified)" : ""}` : "",
    "",
    "Open this secure link to approve or decline. It shows only this quote. No account is needed:",
    linkUrl(config, token),
    "",
    `This link expires on ${expiry.text} (${expiry.label}).`,
    "",
    "This link does not pay anyone or book work by itself. Your property manager still records authority in the app before money is committed.",
    "",
    APP_NAME
  ].filter(Boolean).join("\n");
  return mail.send({
    to,
    subject: `${APP_NAME}: please approve maintenance at ${preview.propertyName} (A$${amount})`,
    text
  });
}

async function createLinkRequest(db, config, mail, user, job, quote, building, body) {
  const ownerEmail = normalEmail(body?.ownerEmail || building.owner_email);
  if (!emailOk(ownerEmail)) return { error: "Add the property owner’s email on the property first." };
  let expiryDays = Math.round(Number(body?.expiryDays ?? DEFAULT_EXPIRY_DAYS));
  if (!expiryDays || expiryDays < 1) expiryDays = DEFAULT_EXPIRY_DAYS;
  if (expiryDays > MAX_EXPIRY_DAYS) expiryDays = MAX_EXPIRY_DAYS;
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const sentToday = (await db.prepare(
    "SELECT COUNT(*) AS n FROM owner_approval_link_requests WHERE organisation_id = ? AND created_at > ?"
  ).get(user.organisation_id, since)).n;
  if (sentToday >= MAX_SENDS_PER_DAY) return { error: "Too many owner links sent today. Try again tomorrow." };
  const existing = await pendingForQuote(db, quote.id);
  if (existing) return { error: "A link is already waiting for the owner on this quote. Cancel or resend it first." };
  if (quote.status !== "open") return { error: "This quote is no longer open." };
  const preview = await buildOwnerApprovalPreview(db, config, job, quote, building);
  const timeZone = String(body?.ownerTimezone || preview.timeZone || "Australia/Melbourne").slice(0, 64);
  const approvalId = newId();
  const requestId = newId();
  const token = newToken();
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + expiryDays * 24 * 3600 * 1000).toISOString();
  await db.prepare(`INSERT INTO property_owner_approvals (
    id, organisation_id, building_id, job_id, quote_id, status, approved_amount_cents,
    approved_on, note, evidence_key, evidence_name, created_by, created_at
  ) VALUES (?, ?, ?, ?, ?, 'requested', NULL, '', '', '', '', ?, ?)`).run(
    approvalId, user.organisation_id, building.id, job.id, quote.id, user.id, now
  );
  await db.prepare(`INSERT INTO owner_approval_link_requests (
    id, organisation_id, building_id, job_id, quote_id, approval_id, owner_email, owner_timezone,
    token_hash, status, expiry_days, expires_at, created_by, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`).run(
    requestId, user.organisation_id, building.id, job.id, quote.id, approvalId, ownerEmail, timeZone,
    hashToken(token), expiryDays, expiresAt, user.id, now
  );
  const delivery = await sendOwnerLinkEmail(mail, config, {
    to: ownerEmail,
    ownerName: building.owner_name,
    managerName: user.name,
    preview,
    token,
    expiresAt,
    timeZone
  });
  await db.prepare("UPDATE owner_approval_link_requests SET last_sent_at = ?, send_count = 1 WHERE id = ?").run(now, requestId);
  await audit(db, {
    actorId: user.id,
    organisationId: user.organisation_id,
    action: "property.owner_link_sent",
    subjectType: "owner_approval_link_request",
    subjectId: requestId,
    detail: { jobId: job.id, quoteId: quote.id, ownerEmail }
  });
  return {
    requestId,
    approvalId,
    emailSent: delivery.sent,
    devLink: !delivery.sent && (config.devMailbox || config.demoMode) ? linkUrl(config, token) : "",
    expiresAt
  };
}

async function requestByToken(db, token) {
  if (!token) return null;
  return db.prepare("SELECT * FROM owner_approval_link_requests WHERE token_hash = ?").get(hashToken(token));
}

async function loadRequestBundle(db, request) {
  if (!request) return null;
  const job = await db.prepare("SELECT * FROM jobs WHERE id = ?").get(request.job_id);
  const quote = await db.prepare("SELECT * FROM quotes WHERE id = ?").get(request.quote_id);
  const building = await db.prepare("SELECT * FROM buildings WHERE id = ?").get(request.building_id);
  const approval = await db.prepare("SELECT * FROM property_owner_approvals WHERE id = ?").get(request.approval_id);
  return { request, job, quote, building, approval };
}

export async function expireOwnerApprovalLinks(db, mail, config, now = new Date()) {
  const iso = now.toISOString();
  const rows = await db.prepare(
    `SELECT * FROM owner_approval_link_requests WHERE status = 'pending' AND expires_at < ?`
  ).all(iso);
  let count = 0;
  for (const row of rows) {
    await db.prepare("UPDATE owner_approval_link_requests SET status = 'expired' WHERE id = ?").run(row.id);
    await db.prepare("UPDATE property_owner_approvals SET status = 'declined', note = ? WHERE id = ? AND status = 'requested'").run(
      "Owner link expired without a response.", row.approval_id
    );
    await notifyUser(db, mail, config, row.created_by, "report",
      "Owner approval link expired",
      `The approval link for quote on "${(await db.prepare("SELECT title FROM jobs WHERE id = ?").get(row.job_id))?.title || "a job"}" expired without a response.`
    );
    count += 1;
  }
  return count;
}

export async function remindOwnerApprovalLinks(db, mail, config, now = new Date()) {
  const soon = new Date(now.getTime() + 24 * 3600 * 1000).toISOString();
  const iso = now.toISOString();
  const rows = await db.prepare(
    `SELECT * FROM owner_approval_link_requests
     WHERE status = 'pending' AND reminder_sent_at = '' AND send_count = 1 AND expires_at > ? AND expires_at <= ?`
  ).all(iso, soon);
  let count = 0;
  for (const row of rows) {
    const bundle = await loadRequestBundle(db, row);
    if (!bundle?.job || !bundle.quote || !bundle.building) continue;
    const preview = await buildOwnerApprovalPreview(db, config, bundle.job, bundle.quote, bundle.building);
    const timeZone = row.owner_timezone || preview.timeZone;
    const expiry = formatInZone(row.expires_at, timeZone);
    const manager = await db.prepare("SELECT name FROM users WHERE id = ?").get(row.created_by);
    const text = [
      `Hello${bundle.building.owner_name ? " " + bundle.building.owner_name : ""},`,
      "",
      "This is a gentle reminder to approve or decline the maintenance quote your property manager sent.",
      "",
      `Work: ${preview.jobTitle} at ${preview.propertyName}`,
      `Amount: A$${(preview.quote.amountCents / 100).toFixed(2)}`,
      "",
      "Use the same link from the first email. If it is missing, ask your property manager to resend it.",
      "",
      `The link expires on ${expiry.text} (${expiry.label}).`,
      "",
      APP_NAME
    ].join("\n");
    await mail.send({
      to: row.owner_email,
      subject: `Reminder: approval needed for ${preview.propertyName}`,
      text
    });
    await db.prepare("UPDATE owner_approval_link_requests SET reminder_sent_at = ? WHERE id = ?").run(iso, row.id);
    count += 1;
  }
  return count;
}

export function registerOwnerApprovalLinkRoutes(app, { db, config, mail, sendError, requireUser, requireJson }) {
  app.get("/api/jobs/:jobId/quotes/:quoteId/owner-approval-preview", requireUser, async (req, res) => {
    if (req.user.role !== PROPERTY_MANAGER) return sendError(res, 403, "Only a property manager can ask the owner to approve.");
    const job = await db.prepare("SELECT * FROM jobs WHERE id = ? AND organisation_id = ?").get(req.params.jobId, req.user.organisation_id);
    if (!job) return sendError(res, 404, "That job is not on your account.");
    const building = await assignedPrivateBuilding(db, req.user, job.building_id);
    if (!building) return sendError(res, 400, "Owner approval links are for a private property on your account.");
    const quote = await db.prepare("SELECT * FROM quotes WHERE id = ? AND job_id = ?").get(req.params.quoteId, job.id);
    if (!quote) return sendError(res, 404, "That quote is not on this job.");
    const pending = await pendingForQuote(db, quote.id);
    res.json({
      preview: await buildOwnerApprovalPreview(db, config, job, quote, building),
      pending: pending ? {
        id: pending.id,
        status: pending.status,
        expiresAt: pending.expires_at,
        ownerEmail: pending.owner_email,
        sendCount: pending.send_count
      } : null
    });
  });

  app.post("/api/jobs/:jobId/quotes/:quoteId/owner-approval-link", requireJson, requireUser, async (req, res) => {
    if (req.user.role !== PROPERTY_MANAGER) return sendError(res, 403, "Only a property manager can ask the owner to approve.");
    const job = await db.prepare("SELECT * FROM jobs WHERE id = ? AND organisation_id = ?").get(req.params.jobId, req.user.organisation_id);
    if (!job) return sendError(res, 404, "That job is not on your account.");
    const building = await assignedPrivateBuilding(db, req.user, job.building_id);
    if (!building) return sendError(res, 400, "Owner approval links are for a private property on your account.");
    const quote = await db.prepare("SELECT * FROM quotes WHERE id = ? AND job_id = ?").get(req.params.quoteId, job.id);
    if (!quote) return sendError(res, 404, "That quote is not on this job.");
    const result = await createLinkRequest(db, config, mail, req.user, job, quote, building, req.body || {});
    if (result.error) return sendError(res, 400, result.error);
    res.status(201).json(result);
  });

  app.post("/api/owner-approval-link-requests/:id/cancel", requireJson, requireUser, async (req, res) => {
    if (req.user.role !== PROPERTY_MANAGER) return sendError(res, 403, "Only a property manager can cancel an owner link.");
    const row = await db.prepare("SELECT * FROM owner_approval_link_requests WHERE id = ?").get(req.params.id);
    if (!row || row.organisation_id !== req.user.organisation_id) return sendError(res, 404, "That request is not on your account.");
    if (row.status !== "pending") return sendError(res, 400, "Only a waiting link can be cancelled.");
    const now = new Date().toISOString();
    await db.prepare("UPDATE owner_approval_link_requests SET status = 'cancelled', cancelled_at = ? WHERE id = ?").run(now, row.id);
    await db.prepare("UPDATE property_owner_approvals SET status = 'declined', note = ? WHERE id = ? AND status = 'requested'").run(
      "Owner link cancelled by the property manager.", row.approval_id
    );
    res.json({ ok: true });
  });

  app.post("/api/owner-approval-link-requests/:id/resend", requireJson, requireUser, async (req, res) => {
    if (req.user.role !== PROPERTY_MANAGER) return sendError(res, 403, "Only a property manager can resend an owner link.");
    const row = await db.prepare("SELECT * FROM owner_approval_link_requests WHERE id = ?").get(req.params.id);
    if (!row || row.organisation_id !== req.user.organisation_id) return sendError(res, 404, "That request is not on your account.");
    if (row.status !== "pending") return sendError(res, 400, "Only a waiting link can be resent.");
    if (row.expires_at < new Date().toISOString()) return sendError(res, 400, "This link has expired. Send a new request.");
    const bundle = await loadRequestBundle(db, row);
    if (!bundle?.job || !bundle.quote || !bundle.building) return sendError(res, 404, "That request is incomplete.");
    const sinceHour = new Date(Date.now() - 3600 * 1000).toISOString();
    if (row.last_sent_at > sinceHour) return sendError(res, 429, "Wait at least an hour before resending the same link.");
    const token = newToken();
    const timeZone = row.owner_timezone || (await regionTimeZone(db, bundle.building));
    const preview = await buildOwnerApprovalPreview(db, config, bundle.job, bundle.quote, bundle.building);
    const delivery = await sendOwnerLinkEmail(mail, config, {
      to: row.owner_email,
      ownerName: bundle.building.owner_name,
      managerName: req.user.name,
      preview,
      token,
      expiresAt: row.expires_at,
      timeZone
    });
    const now = new Date().toISOString();
    await db.prepare("UPDATE owner_approval_link_requests SET token_hash = ?, last_sent_at = ?, send_count = send_count + 1 WHERE id = ?").run(
      hashToken(token), now, row.id
    );
    res.json({
      emailSent: delivery.sent,
      devLink: !delivery.sent && (config.devMailbox || config.demoMode) ? linkUrl(config, token) : ""
    });
  });

  app.get("/api/owner-approval-links/preview", async (req, res) => {
    const token = String(req.query.token || "");
    const row = await requestByToken(db, token);
    if (!row || row.status !== "pending" || row.expires_at < new Date().toISOString()) {
      return sendError(res, 404, "This approval link is not available.");
    }
    const bundle = await loadRequestBundle(db, row);
    if (!bundle?.job || !bundle.quote || !bundle.building) return sendError(res, 404, "This approval link is not available.");
    const preview = await buildOwnerApprovalPreview(db, config, bundle.job, bundle.quote, bundle.building);
    const expiry = formatInZone(row.expires_at, row.owner_timezone || preview.timeZone);
    res.json({
      propertyName: preview.propertyName,
      jobTitle: preview.jobTitle,
      area: preview.area,
      instructions: preview.instructions,
      quoteAmountCents: preview.quote.amountCents,
      scope: preview.quote.scope,
      quoteNote: preview.quote.note,
      startFormatted: preview.quote.startFormatted,
      timeZoneLabel: preview.quote.timeZoneLabel,
      contractor: preview.contractor,
      equipmentPhotos: preview.equipmentPhotos.map(p => ({
        id: p.id,
        label: p.label,
        url: `/api/owner-approval-links/photo?token=${encodeURIComponent(token)}&photoId=${encodeURIComponent(p.id)}`
      })),
      expiresAt: row.expires_at,
      expiresFormatted: expiry.text,
      expiresZoneLabel: expiry.label
    });
  });

  app.get("/api/owner-approval-links/photo", async (req, res) => {
    const token = String(req.query.token || "");
    const photoId = String(req.query.photoId || "");
    const row = await requestByToken(db, token);
    if (!row || row.status !== "pending" || row.expires_at < new Date().toISOString()) {
      return sendError(res, 404, "This approval link is not available.");
    }
    const photo = await db.prepare("SELECT * FROM building_asset_photos WHERE id = ?").get(photoId);
    if (!photo) return sendError(res, 404, "This approval link is not available.");
    const job = await db.prepare("SELECT asset_id FROM jobs WHERE id = ?").get(row.job_id);
    if (!job || job.asset_id !== photo.asset_id) return sendError(res, 404, "This approval link is not available.");
    const bytes = await readObject(config, "photo", photo.stored_name);
    if (!bytes) return sendError(res, 404, "This approval link is not available.");
    res.setHeader("Content-Type", photo.content_type || "image/jpeg");
    res.setHeader("Cache-Control", "private, no-store");
    res.send(bytes);
  });

  app.post("/api/owner-approval-links/respond", requireJson, async (req, res) => {
    const token = String(req.body?.token || "");
    const choice = String(req.body?.choice || "");
    const comment = String(req.body?.comment || "").trim().slice(0, 1000);
    const row = await requestByToken(db, token);
    if (!row || row.status !== "pending" || row.expires_at < new Date().toISOString()) {
      return sendError(res, 404, "This approval link is not available.");
    }
    if (!["approve", "decline"].includes(choice)) return sendError(res, 400, "Choose approve or decline.");
    const bundle = await loadRequestBundle(db, row);
    if (!bundle?.quote) return sendError(res, 404, "This approval link is not available.");
    const now = new Date().toISOString();
    const approvedOn = now.slice(0, 10);
    const status = choice === "approve" ? "approved" : "declined";
    await db.prepare(`UPDATE owner_approval_link_requests SET status = ?, responded_at = ?, response_comment = ?, response_choice = ? WHERE id = ?`).run(
      status, now, comment, choice, row.id
    );
    const evidenceText = [
      `Owner response via secure link`,
      `Choice: ${choice}`,
      `At: ${now}`,
      comment ? `Comment: ${comment}` : ""
    ].filter(Boolean).join("\n");
    const evidenceKey = row.approval_id + "-link-response.txt";
    await saveObject(config, "document", evidenceKey, Buffer.from(evidenceText, "utf8"), "text/plain");
    if (choice === "approve") {
      await db.prepare(`UPDATE property_owner_approvals SET status = 'received', approved_amount_cents = ?, approved_on = ?, note = ?, evidence_key = ?, evidence_name = ? WHERE id = ?`).run(
        bundle.quote.price_cents, approvedOn, comment || "Approved via owner link.", evidenceKey, "owner-link-response.txt", row.approval_id
      );
    } else {
      await db.prepare(`UPDATE property_owner_approvals SET status = 'declined', note = ?, evidence_key = ?, evidence_name = ? WHERE id = ?`).run(
        comment || "Declined via owner link.", evidenceKey, "owner-link-response.txt", row.approval_id
      );
    }
    await notifyUser(db, mail, config, row.created_by, "report",
      choice === "approve" ? "Owner approved the quote" : "Owner declined the quote",
      `The owner ${choice === "approve" ? "approved" : "declined"} the quote on "${bundle.job.title}"${comment ? ": " + comment : "."}`
    );
    await audit(db, {
      actorId: row.created_by,
      organisationId: row.organisation_id,
      action: choice === "approve" ? "property.owner_link_approved" : "property.owner_link_declined",
      subjectType: "owner_approval_link_request",
      subjectId: row.id,
      detail: { jobId: row.job_id, quoteId: row.quote_id }
    });
    res.json({ ok: true, choice });
  });
}