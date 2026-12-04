import fs from "node:fs";
import path from "node:path";
import { readObject, saveObject } from "./storage.js";
import { audit } from "./db.js";
import { newId } from "./ids.js";
import { applyTemplate } from "./mail.js";
import { deliverNotice } from "./notify.js";
import { contractorNeedsLicence, tradeRequiresLicence } from "./trade-licence.js";
import { APP_NAME } from "./branding.js";

import { MAX_UPLOAD_BYTES } from "./upload-limits.js";

const MAX_BYTES = MAX_UPLOAD_BYTES;
const TYPES = {
  "application/pdf": ".pdf",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/msword": ".doc"
};
const BY_EXT = Object.fromEntries(Object.entries(TYPES).map(([mime, ext]) => [ext, mime]));
const BLOCKED_EXT = new Set([".exe", ".dll", ".js", ".mjs", ".sh", ".bat", ".cmd", ".com", ".scr", ".html", ".htm", ".svg", ".app"]);
export const DEFAULT_MIN_COVER_CENTS = 500_000_000;
export const REAL_ID_FEATURE = {
  enabled: false,
  provider: "",
  message: "Real ID checks are not connected yet."
};
export const VERIFICATION_DISCLAIMER = "Verified means required documents are on file and approved by the platform owner. TaskSpeck does not guarantee the work.";
const REMINDER_THRESHOLDS = [60, 30, 14, 7, 0];
/** Managers with active jobs are told at these horizons only (contractors get the full list). */
export const MANAGER_EXPIRY_ALERT_DAYS = new Set([14, 7, 0]);
const RENEWAL_SOON_DAYS = 60;

export function minCoverMillions(settings) {
  const dollars = Number(settings?.minCoverCents ?? DEFAULT_MIN_COVER_CENTS) / 100;
  return Math.max(5, Math.round(dollars / 1_000_000));
}

export async function closeReader() {
  const reader = await import("./read-document.js");
  return reader.closeReader();
}

export function acceptedType(mime, filename) {
  const ext = path.extname(String(filename || "")).toLowerCase();
  if (BLOCKED_EXT.has(ext)) return "";
  if (TYPES[mime]) return mime;
  return BY_EXT[ext] || "";
}

export function fileIsSafe(buffer, mime) {
  if (!buffer?.length) return false;
  if (buffer[0] === 0x4d && buffer[1] === 0x5a) return false;
  if (buffer[0] === 0x7f && buffer[1] === 0x45 && buffer[2] === 0x4c && buffer[3] === 0x46) return false;
  if (buffer.slice(0, 2).toString() === "#!") return false;
  if (mime === "application/pdf") return buffer.slice(0, 5).toString() === "%PDF-";
  if (mime === "image/jpeg") return buffer[0] === 0xff && buffer[1] === 0xd8;
  if (mime === "image/png") return buffer.slice(0, 8).toString("hex") === "89504e470d0a1a0a";
  if (mime === "image/webp") return buffer.slice(0, 4).toString() === "RIFF" && buffer.slice(8, 12).toString() === "WEBP";
  if (mime === "image/heic" || mime === "image/heif") return buffer.slice(4, 8).toString() === "ftyp";
  if (mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return buffer[0] === 0x50 && buffer[1] === 0x4b;
  if (mime === "application/msword") return buffer.slice(0, 4).toString("hex") === "d0cf11e0";
  return false;
}

export async function readDocumentBytes(buffer, mime) {
  const reader = await import("./read-document.js");
  return reader.readDocumentBytes(buffer, mime);
}

export function lookupVbaLicence() {
  return {
    available: false,
    source: "Victorian Building Authority",
    message: "Public register lookup is not connected yet. Documents stay owner-checked only."
  };
}

export function alertDay(expiry, today) {
  const days = daysUntil(expiry, today);
  if (REMINDER_THRESHOLDS.includes(days)) return days;
  return null;
}

export function dueAlertDays(expiry, today) {
  const days = daysUntil(expiry, today);
  if (!Number.isFinite(days)) return [];
  if (days < 0) return [0];
  return REMINDER_THRESHOLDS.filter(threshold => threshold === days);
}

function daysUntil(expiry, today) {
  return Math.round((Date.parse(expiry + "T00:00:00Z") - Date.parse(today + "T00:00:00Z")) / 86400000);
}

function docIsCurrent(row, today) {
  return !!(row && row.expiry_on && row.expiry_on >= today && row.owner_check !== "rejected");
}

function docIsApprovedCurrent(row, today) {
  return !!(row && row.expiry_on && row.expiry_on >= today && row.owner_check === "checked");
}

export async function effectiveDocuments(db, userId, today) {
  const rows = await db.prepare("SELECT * FROM contractor_documents WHERE user_id = ? ORDER BY created_at DESC").all(userId);
  const pick = (kind) => {
    const kindRows = rows.filter(row => row.kind === kind);
    const approved = kindRows.find(row => docIsApprovedCurrent(row, today));
    if (approved) return approved;
    const pendingCurrent = kindRows.find(row => docIsCurrent(row, today));
    return pendingCurrent || kindRows[0] || null;
  };
  return { licence: pick("licence"), insurance: pick("insurance") };
}

export async function latestDocuments(db, userId, today = new Date().toISOString().slice(0, 10)) {
  return effectiveDocuments(db, userId, today);
}

export function verificationChecklist({ needsLicence, licence, insurance, minMillions, verified, status, today }) {
  const items = [
    {
      key: "insurance",
      label: "Public liability insurance (" + minMillions + "m or more)",
      done: verified || docIsApprovedCurrent(insurance, today)
    }
  ];
  if (needsLicence) {
    items.unshift({
      key: "licence",
      label: "Trade licence (where required)",
      done: verified || docIsApprovedCurrent(licence, today)
    });
  }
  items.push({ key: "status", label: "Owner review", done: status === "Verified" || status === "Renewal required" });
  return items;
}

export async function contractorVerification(db, userId, config, today = new Date().toISOString().slice(0, 10)) {
  const { moneySettings } = await import("./payments.js");
  const settings = await moneySettings(db, config);
  const minMillions = minCoverMillions(settings);
  const user = await db.prepare("SELECT suspended, suspended_reason, trades FROM users WHERE id = ?").get(userId);
  const trades = JSON.parse(user?.trades || "[]");
  const needsLicence = contractorNeedsLicence(trades, settings);
  const { licence, insurance } = await effectiveDocuments(db, userId, today);

  if (user?.suspended) {
    return statusPayload({
      verified: false,
      status: "Suspended",
      badge: "Suspended",
      minMillions,
      licence,
      insurance,
      needsLicence,
      suspendedReason: user.suspended_reason || "",
      today
    });
  }

  const licenceOk = !needsLicence || docIsApprovedCurrent(licence, today);
  const insuranceOk = docIsApprovedCurrent(insurance, today)
    && Number(insurance?.cover_millions || 0) >= minMillions;
  const verified = !!(licenceOk && insuranceOk);

  const renewalSoon = [licence, insurance].filter(Boolean).some(row => {
    if (!row.expiry_on || row.owner_check !== "checked") return false;
    const left = daysUntil(row.expiry_on, today);
    return left >= 0 && left <= RENEWAL_SOON_DAYS;
  });

  const rejected = licence?.owner_check === "rejected" || insurance?.owner_check === "rejected";
  const waitingOwner = !verified && !rejected && [licence, insurance].filter(Boolean).some(row => !row.owner_check || row.owner_check === "");

  let status = "Pending verification";
  let badge = "Pending verification";
  if (verified && renewalSoon) {
    status = "Renewal required";
    badge = "Verified";
  } else if (verified) {
    status = "Verified";
    badge = "Verified";
  } else if (rejected) {
    badge = "Waiting for new documents";
  } else if (waitingOwner) {
    badge = "Waiting for owner check";
  } else if (!licence && needsLicence) {
    badge = "Upload trade licence";
  } else if (!insurance) {
    badge = "Upload insurance";
  }

  return statusPayload({
    verified,
    status,
    badge,
    minMillions,
    licence,
    insurance,
    needsLicence,
    renewalSoon,
    today
  });
}

function statusPayload({ verified, status, badge, minMillions, licence, insurance, needsLicence, renewalSoon = false, suspendedReason = "", today = new Date().toISOString().slice(0, 10) }) {
  return {
    verified,
    status,
    badge,
    disclaimer: VERIFICATION_DISCLAIMER,
    minCoverMillions: minMillions,
    licenceExpiry: licence?.expiry_on || "",
    insuranceExpiry: insurance?.expiry_on || "",
    coverMillions: Number(insurance?.cover_millions || 0),
    licenceNumber: licence?.licence_number || "",
    licenceLabel: licence?.licence_number ? `Licence ${licence.licence_number}` : (needsLicence ? "Licence on file" : "No trade licence required"),
    licenceUntil: licence?.expiry_on || "",
    insuranceUntil: insurance?.expiry_on || "",
    needsLicence,
    renewalSoon,
    suspendedReason,
    checklist: verificationChecklist({ needsLicence, licence, insurance, minMillions, verified, status, today }),
    realId: REAL_ID_FEATURE
  };
}

export async function complianceBlock(db, userId, today, config = {}, context = {}) {
  const user = await db.prepare("SELECT suspended, suspended_reason, trades FROM users WHERE id = ?").get(userId);
  if (user?.suspended) {
    const reason = String(user.suspended_reason || "").trim();
    return reason ? `This account is suspended: ${reason}` : "This account is suspended.";
  }
  const { moneySettings } = await import("./payments.js");
  const settings = await moneySettings(db, config);
  const trades = JSON.parse(user?.trades || "[]");
  const jobTradeId = context.jobTradeId;
  const needsLicence = contractorNeedsLicence(trades, settings)
    || (jobTradeId && tradeRequiresLicence(jobTradeId, settings));

  const { licence, insurance } = await effectiveDocuments(db, userId, today);
  let minMillions = minCoverMillions(settings);
  if (context.buildingId) {
    const building = await db.prepare("SELECT min_insurance_millions FROM buildings WHERE id = ?").get(context.buildingId);
    if (building?.min_insurance_millions != null) {
      minMillions = Math.max(minMillions, Number(building.min_insurance_millions));
    }
  }

  if (!config.contractorDocsOptional) {
    if (needsLicence && !licence) return "Upload a current trade licence before taking new work.";
    if (!insurance) return "Upload current public liability insurance before taking new work.";
    if (Number(insurance.cover_millions || 0) < minMillions) {
      return `Public liability cover must be at least $${minMillions} million on the insurance you upload.`;
    }
    if (licence?.owner_check === "rejected") return "Your licence was not approved. Upload a new one.";
    if (insurance?.owner_check === "rejected") return "Your insurance was not approved. Upload a new one.";
  }
  for (const row of [licence, insurance].filter(Boolean)) {
    if (row.expiry_on && row.expiry_on < today) {
      const label = row.kind === "insurance" ? "insurance" : "licence";
      return `The ${label} on file expired on ${row.expiry_on}. Upload a current one before taking new work.`;
    }
  }
  if (insurance && Number(insurance.cover_millions || 0) < minMillions) {
    return `Public liability cover must be at least $${minMillions} million on the insurance on file.`;
  }
  const approved = await contractorVerification(db, userId, config, today);
  if (!approved.verified && !config.contractorDocsOptional) {
    if (needsLicence && licence && licence.owner_check !== "checked") return "Your licence is waiting for owner approval before you can quote.";
    if (insurance && insurance.owner_check !== "checked") return "Your insurance is waiting for owner approval before you can quote.";
  }
  return "";
}

async function platformOwners(db) {
  return await db.prepare("SELECT id, email, name FROM users WHERE role = 'platform_owner'").all();
}

export async function notifyExpiredDocumentOnUpload(db, mail, config, docRow, contractorUser) {
  if (!docRow.expiry_on) return;
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  if (docRow.expiry_on >= today) return;
  const subject = "Uploaded document is already expired";
  const contractorText = `Your ${docRow.kind} (${docRow.original_name}) shows an expiry date in the past (${docRow.expiry_on}). Upload a current document. The platform owner has been told it is not acceptable until replaced.`;
  if (contractorUser?.id) {
    await deliverNotice(db, mail, config, {
      userId: contractorUser.id,
      email: contractorUser.email,
      event: "document_expired",
      subject,
      text: contractorText
    });
  }
  const owners = await platformOwners(db);
  const ownerText = `${contractorUser?.name || "A contractor"} uploaded ${docRow.kind} that is already expired (${docRow.expiry_on}). Marked not acceptable until a current file is uploaded.`;
  for (const owner of owners) {
    await deliverNotice(db, mail, config, {
      userId: owner.id,
      email: owner.email,
      event: "document_expired",
      subject: "Expired document uploaded",
      text: ownerText,
      link: "/#/office/documents"
    });
  }
}

export async function notifyOwnersNewDocument(db, mail, config, docRow, contractorName) {
  const owners = await platformOwners(db);
  if (!owners.length) return;
  const now = new Date().toISOString();
  const subject = "Contractor document waiting for review";
  const text = `${contractorName || "A contractor"} submitted ${docRow.kind} (${docRow.original_name}). Open Back office → documents to review. Extracted fields are unverified until you approve.`;
  for (const owner of owners) {
    await deliverNotice(db, mail, config, {
      userId: owner.id,
      email: owner.email,
      event: "document_review",
      subject,
      text,
      link: "/#/office/documents"
    });
  }
  await db.prepare("UPDATE contractor_documents SET owner_submit_notified_at = ? WHERE id = ?").run(now, docRow.id);
}

export async function sendOwnerPendingDocumentReminders(db, mail, config, now = new Date()) {
  const cutoff = new Date(now.getTime() - 2 * 86400000).toISOString();
  const rows = await db.prepare(`SELECT contractor_documents.*, users.name AS contractor_name
    FROM contractor_documents JOIN users ON users.id = contractor_documents.user_id
    WHERE contractor_documents.owner_check = '' AND contractor_documents.owner_pending_reminded_at = ''
      AND contractor_documents.created_at <= ?`).all(cutoff);
  let sent = 0;
  const owners = await platformOwners(db);
  for (const row of rows) {
    const subject = "Reminder: document still waiting for review";
    const text = `${row.contractor_name}'s ${row.kind} has waited more than two days. Open Back office → documents.`;
    for (const owner of owners) {
      await deliverNotice(db, mail, config, { userId: owner.id, email: owner.email, event: "document_review", subject, text });
    }
    await db.prepare("UPDATE contractor_documents SET owner_pending_reminded_at = ? WHERE id = ?").run(now.toISOString(), row.id);
    sent += 1;
  }
  return sent;
}

export function registerDocumentRoutes(app, { db, config, mail, sendError, requireUser, requireJson }) {
  const documentsPath = config.documentsPath || path.join(config.root, "var", "documents");
  fs.mkdirSync(documentsPath, { recursive: true });

  app.post("/api/documents", requireJson, requireUser, async (req, res) => {
    if (req.user.role !== "contractor") return sendError(res, 403, "Only a contractor uploads licence and insurance.");
    if (req.body?.declaration !== true) return sendError(res, 400, "Tick the declaration that the document is true, current, and your responsibility.");
    const filename = String(req.body?.filename || "document").slice(0, 120);
    const mime = acceptedType(String(req.body?.mime || ""), filename);
    if (!mime) return sendError(res, 400, "Upload a PDF, a photo (JPEG, PNG, WebP or HEIC), or a Word document. Programs and other files are refused.");
    const bytes = Buffer.from(String(req.body?.dataBase64 || ""), "base64");
    if (!bytes.length || bytes.length > MAX_BYTES) return sendError(res, 400, "The file is missing or larger than 8 MB.");
    if (!fileIsSafe(bytes, mime)) return sendError(res, 400, "That file does not match the type you named, or it is not a document.");
    const kind = req.body?.kind === "insurance" ? "insurance" : req.body?.kind === "licence" ? "licence" : "";
    if (!kind) return sendError(res, 400, "Say whether this is a licence or insurance.");
    let suggestions;
    try {
      suggestions = await readDocumentBytes(bytes, mime);
    } catch {
      suggestions = {
        textFound: false,
        suggestedExpiry: "",
        suggestedNumber: "",
        suggestedKind: "",
        note: "The reader hit an error on this file. It is still stored. Type the expiry and number yourself. A reader problem does not stop you from quoting or working.",
        readerStatus: "error",
        readerBlocksJobs: false
      };
    }
    const expiry = calendarDate(req.body?.expiry) || suggestions.suggestedExpiry;
    const number = String(req.body?.licenceNumber || suggestions.suggestedNumber || "").slice(0, 40);
    let coverMillions = 0;
    if (kind === "insurance") {
      const { moneySettings } = await import("./payments.js");
      const minMillions = minCoverMillions(await moneySettings(db, config));
      coverMillions = Number(req.body?.coverMillions);
      if (!Number.isFinite(coverMillions) || coverMillions < minMillions) {
        return sendError(res, 400, `Enter public liability cover of at least $${minMillions} million.`);
      }
      coverMillions = Math.min(999, Math.round(coverMillions));
    }
    const id = newId();
    const stored = id + TYPES[mime];
    await saveObject(config, "document", stored, bytes, mime);
    const now = new Date().toISOString();
    await db.prepare(`INSERT INTO contractor_documents
      (id, user_id, kind, stored_name, original_name, mime, declared, declared_at, expiry_on, licence_number, suggested_expiry, suggested_number, suggested_kind, cover_millions, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, req.user.id, kind, stored, filename, mime, now, expiry, number,
      suggestions.suggestedExpiry, suggestions.suggestedNumber, suggestions.suggestedKind, coverMillions, now
    );
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "document.declared", subjectType: "document", subjectId: id, detail: { kind, expiry, coverMillions } });
    const row = await db.prepare("SELECT * FROM contractor_documents WHERE id = ?").get(id);
    await notifyOwnersNewDocument(db, mail, config, row, req.user.name);
    await notifyExpiredDocumentOnUpload(db, mail, config, row, req.user);
    if (suggestions.readerStatus === "error") {
      const { recordDocumentReadFailure } = await import("./chloe-governance.js");
      await recordDocumentReadFailure(db, id, req.user.id);
    }
    const status = await contractorVerification(db, req.user.id, config);
    res.status(201).json({
      document: publicDoc(row),
      suggestions,
      register: lookupVbaLicence(),
      badge: status.badge,
      verified: status.verified,
      status: status.status,
      checklist: status.checklist,
      disclaimer: status.disclaimer
    });
  });

  app.get("/api/documents", requireUser, async (req, res) => {
    const userId = req.user.role === "contractor" ? req.user.id : String(req.query.contractorId || "");
    if (!userId) {
      return res.json({
        documents: [],
        badge: "Pending verification",
        verified: false,
        status: "Pending verification",
        realId: REAL_ID_FEATURE,
        register: lookupVbaLicence(),
        disclaimer: VERIFICATION_DISCLAIMER
      });
    }
    if (!await canView(db, req.user, userId)) return sendError(res, 403, "You cannot open those documents.");
    const documents = (await db.prepare("SELECT * FROM contractor_documents WHERE user_id = ? ORDER BY created_at DESC").all(userId)).map(publicDoc);
    const status = await contractorVerification(db, userId, config);
    res.json({
      documents,
      badge: status.badge,
      verified: status.verified,
      status: status.status,
      checklist: status.checklist,
      minCoverMillions: status.minCoverMillions,
      coverMillions: status.coverMillions,
      licenceUntil: status.licenceExpiry,
      insuranceUntil: status.insuranceExpiry,
      needsLicence: status.needsLicence,
      disclaimer: status.disclaimer,
      realId: REAL_ID_FEATURE,
      register: lookupVbaLicence()
    });
  });

  app.get("/api/documents/:id/file", requireUser, async (req, res) => {
    const row = await db.prepare("SELECT * FROM contractor_documents WHERE id = ?").get(req.params.id);
    if (!row || !await canView(db, req.user, row.user_id)) return sendError(res, 403, "You cannot open that document.");
    const bytes = await readObject(config, "document", row.stored_name);
    if (!bytes) return sendError(res, 404, "That file is missing.");
    res.setHeader("Content-Type", row.mime);
    res.setHeader("Content-Disposition", "inline; filename=\"" + row.original_name.replace(/"/g, "") + "\"");
    res.send(bytes);
  });

  app.get("/api/notifications", requireUser, async (req, res) => {
    const rows = await db.prepare("SELECT id, body, created_at, read_at FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 50").all(req.user.id);
    res.json({ notifications: rows });
  });

  app.post("/api/notifications/:id/read", requireJson, requireUser, async (req, res) => {
    const row = await db.prepare("SELECT id FROM notifications WHERE id = ? AND user_id = ?").get(req.params.id, req.user.id);
    if (!row) return sendError(res, 404, "That notice is not on your account.");
    const now = new Date().toISOString();
    await db.prepare("UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE id = ?").run(now, row.id);
    res.json({ ok: true, readAt: now });
  });

  app.post("/api/documents/alerts/run", requireJson, requireUser, async (req, res) => {
    if (req.user.role !== "platform_owner") return sendError(res, 403, "Only the platform owner runs the reminder check.");
    const today = calendarDate(req.body?.today);
    if (!today) return sendError(res, 400, "Give the day to check, as YYYY-MM-DD.");
    const sent = await sendDueAlerts(db, mail, config, today);
    res.json({ sent });
  });
}

async function managersWithActiveJobs(db, contractorId) {
  return await db.prepare(`SELECT DISTINCT users.id, users.email FROM users
    JOIN jobs ON jobs.organisation_id = users.organisation_id
    WHERE jobs.contractor_user_id = ? AND jobs.stage NOT IN ('open', 'released')
    AND users.role IN ('building_manager', 'oc_manager', 'property_manager')`).all(contractorId);
}

async function flagContractorComplianceJobs(db, mail, config, contractorId, doc) {
  const jobs = await db.prepare(`SELECT id, created_by, title FROM jobs
    WHERE contractor_user_id = ? AND stage NOT IN ('open', 'released')`).all(contractorId);
  const now = new Date().toISOString();
  for (const job of jobs) {
    await db.prepare("UPDATE jobs SET compliance_review = 1 WHERE id = ?").run(job.id);
    await db.prepare("INSERT INTO job_events (job_id, at, actor_name, body) VALUES (?, ?, ?, ?)").run(
      job.id, now, APP_NAME, `The contractor's ${doc.kind} expired on ${doc.expiry_on}. Review the job before more work or payment.`
    );
    const manager = await db.prepare("SELECT id, email FROM users WHERE id = ?").get(job.created_by);
    if (manager?.id) {
      await deliverNotice(db, mail, config, {
        userId: manager.id,
        email: manager.email,
        event: "expiry",
        subject: "Contractor document expired",
        text: `The ${doc.kind} for your active job "${job.title}" has expired. The Verified badge is removed and new quotes are blocked until renewal is approved.`
      });
    }
  }
}

export async function sendDueAlerts(db, mail, config, today) {
  const docs = await db.prepare("SELECT contractor_documents.*, users.email, users.name FROM contractor_documents JOIN users ON users.id = contractor_documents.user_id").all();
  let sent = 0;
  const contractorReminders = new Map();

  for (const doc of docs) {
    if (!doc.expiry_on) continue;
    const due = dueAlertDays(doc.expiry_on, today);
    if (!due.length) continue;
    const left = daysUntil(doc.expiry_on, today);

    for (const days of due) {
      const already = await db.prepare("SELECT 1 FROM document_alerts WHERE document_id = ? AND user_id = ? AND days_before = ?").get(doc.id, doc.user_id, days);
      if (already) continue;

      if (MANAGER_EXPIRY_ALERT_DAYS.has(days)) {
        if (days === 0) await flagContractorComplianceJobs(db, mail, config, doc.user_id, doc);
        const managers = await managersWithActiveJobs(db, doc.user_id);
        for (const person of managers) {
          const mgrAlready = await db.prepare("SELECT 1 FROM document_alerts WHERE document_id = ? AND user_id = ? AND days_before = ?").get(doc.id, person.id, days);
          if (mgrAlready) continue;
          const when = days === 0
            ? `has expired (${doc.expiry_on})`
            : `expires on ${doc.expiry_on} (${left} days left)`;
          const subject = days === 0 ? "A contractor document has expired" : "A contractor document is close to expiry";
          const note = await applyTemplate(db, "document-expiry", subject, `${doc.name}'s ${doc.kind} ${when}. Review active jobs with this contractor.`, { name: doc.name, kind: doc.kind, when });
          await deliverNotice(db, mail, config, { userId: person.id, email: person.email, event: "expiry", subject: note.subject, text: note.text });
          await db.prepare("INSERT INTO document_alerts (document_id, user_id, days_before, sent_at) VALUES (?, ?, ?, ?)").run(doc.id, person.id, days, new Date().toISOString());
          sent += 1;
        }
      }

      const key = doc.user_id;
      if (!contractorReminders.has(key)) {
        contractorReminders.set(key, { doc, email: doc.email, lines: [] });
      }
      const bucket = contractorReminders.get(key);
      const when = days === 0 ? `has expired (${doc.expiry_on})` : `expires on ${doc.expiry_on} (${left} days left)`;
      bucket.lines.push(`${doc.kind} ${when}`);
      await db.prepare("INSERT INTO document_alerts (document_id, user_id, days_before, sent_at) VALUES (?, ?, ?, ?)").run(doc.id, doc.user_id, days, new Date().toISOString());
    }
  }

  for (const bucket of contractorReminders.values()) {
    const body = bucket.lines.join(" ") + " The Verified badge is removed when a required document is expired until renewal is approved.";
    const note = await applyTemplate(db, "document-expiry", "Document expiry reminder", body, { name: bucket.doc.name, kind: bucket.doc.kind, when: body });
    await deliverNotice(db, mail, config, {
      userId: bucket.doc.user_id,
      email: bucket.email,
      event: "expiry",
      subject: note.subject,
      text: note.text
    });
    sent += 1;
  }
  return sent;
}

async function canView(db, user, ownerId) {
  if (user.role === "platform_owner") return true;
  if (user.id === ownerId) return true;
  if (!["building_manager", "oc_manager", "property_manager"].includes(user.role)) return false;
  const link = await db.prepare(`SELECT 1 FROM quotes
    JOIN jobs ON jobs.id = quotes.job_id
    WHERE quotes.contractor_user_id = ? AND jobs.organisation_id = ?`).get(ownerId, user.organisation_id);
  return !!link;
}

function publicDoc(row) {
  let badge = "Unverified";
  if (row.owner_check === "checked") badge = "Owner checked";
  else if (row.owner_check === "rejected") badge = "Owner rejected";
  return {
    id: row.id,
    kind: row.kind,
    filename: row.original_name,
    expiry: row.expiry_on,
    licenceNumber: row.licence_number,
    coverMillions: Number(row.cover_millions || 0),
    ownerCheck: row.owner_check || "",
    ownerNote: row.owner_note || "",
    declaredAt: row.declared_at,
    suggestedExpiry: row.suggested_expiry,
    suggestedNumber: row.suggested_number,
    suggestedKind: row.suggested_kind,
    badge,
    unverifiedExtract: "Numbers and dates from the upload are unverified until the owner approves."
  };
}

function calendarDate(value) {
  const text = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return "";
  const [year, month, day] = text.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return "";
  return text;
}