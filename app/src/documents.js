import fs from "node:fs";
import path from "node:path";
import { readObject, saveObject } from "./storage.js";
import { audit } from "./db.js";
import { newId } from "./ids.js";
import { applyTemplate } from "./mail.js";

import { MAX_UPLOAD_BYTES, dataUrlByteLength } from "./upload-limits.js";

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
    message: "Public register lookup is not connected yet. The badge stays Documents checked (self-declared)."
  };
}

export function alertDay(expiry, today) {
  const days = daysUntil(expiry, today);
  if (days === 30 || days === 7 || days === 0) return days;
  return null;
}

export function dueAlertDays(expiry, today) {
  const days = daysUntil(expiry, today);
  if (!Number.isFinite(days)) return [];
  const due = [];
  if (days <= 30) due.push(30);
  if (days <= 7) due.push(7);
  if (days <= 0) due.push(0);
  return due;
}

function daysUntil(expiry, today) {
  return Math.round((Date.parse(expiry + "T00:00:00Z") - Date.parse(today + "T00:00:00Z")) / 86400000);
}

export async function complianceBlock(db, userId, today) {
  const rows = await db.prepare("SELECT kind, expiry_on, created_at FROM contractor_documents WHERE user_id = ? ORDER BY created_at DESC").all(userId);
  const latest = {};
  for (const row of rows) if (!latest[row.kind]) latest[row.kind] = row;
  const expired = Object.values(latest).find(row => row.expiry_on && row.expiry_on < today);
  if (!expired) return "";
  const label = expired.kind === "insurance" ? "insurance" : "licence";
  return `The ${label} on file expired on ${expired.expiry_on}. Upload a current one before taking new work.`;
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
    const id = newId();
    const stored = id + TYPES[mime];
    await saveObject(config, "document", stored, bytes, mime);
    const now = new Date().toISOString();
    await db.prepare(`INSERT INTO contractor_documents
      (id, user_id, kind, stored_name, original_name, mime, declared, declared_at, expiry_on, licence_number, suggested_expiry, suggested_number, suggested_kind, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, req.user.id, kind, stored, filename, mime, now, expiry, number,
      suggestions.suggestedExpiry, suggestions.suggestedNumber, suggestions.suggestedKind, now
    );
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "document.declared", subjectType: "document", subjectId: id, detail: { kind, expiry } });
    res.status(201).json({
      document: publicDoc(await db.prepare("SELECT * FROM contractor_documents WHERE id = ?").get(id)),
      suggestions,
      register: lookupVbaLicence(),
      badge: "Documents checked (self-declared)"
    });
  });

  app.get("/api/documents", requireUser, async (req, res) => {
    const userId = req.user.role === "contractor" ? req.user.id : String(req.query.contractorId || "");
    if (!userId) return res.json({ documents: [], badge: "Documents checked (self-declared)" });
    if (!await canView(db, req.user, userId)) return sendError(res, 403, "You cannot open those documents.");
    const documents = (await db.prepare("SELECT * FROM contractor_documents WHERE user_id = ? ORDER BY created_at DESC").all(userId)).map(publicDoc);
    res.json({ documents, badge: "Documents checked (self-declared)" });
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
    const sent = await sendDueAlerts(db, mail, today);
    res.json({ sent });
  });
}

export async function sendDueAlerts(db, mail, today) {
  const docs = await db.prepare("SELECT contractor_documents.*, users.email, users.name FROM contractor_documents JOIN users ON users.id = contractor_documents.user_id").all();
  let sent = 0;
  for (const doc of docs) {
    if (!doc.expiry_on) continue;
    const left = daysUntil(doc.expiry_on, today);
    const due = dueAlertDays(doc.expiry_on, today);
    if (!due.length) continue;
    const managers = await managersFor(db, doc.user_id);
    const people = [{ id: doc.user_id, email: doc.email, audience: "contractor" }, ...managers];
    for (const days of due) {
      for (const person of people) {
        const already = await db.prepare("SELECT 1 FROM document_alerts WHERE document_id = ? AND user_id = ? AND days_before = ?").get(doc.id, person.id, days);
        if (already) continue;
        const when = days === 0 ? `has expired (${doc.expiry_on})` : `expires on ${doc.expiry_on} (${left} days left). This is the ${days}-day reminder`;
        const note = await applyTemplate(db, "document-expiry", days === 0 ? "A document has expired" : "A document is close to expiry", `${doc.name}'s ${doc.kind} ${when}. The badge stays Documents checked (self-declared).`, { name: doc.name, kind: doc.kind, when });
        const body = note.text;
        await mail.send({ to: person.email, subject: note.subject, text: body });
        await db.prepare("INSERT INTO notifications (id, user_id, body, created_at) VALUES (?, ?, ?, ?)").run(newId(), person.id, body, new Date().toISOString());
        await db.prepare("INSERT INTO document_alerts (document_id, user_id, days_before, sent_at) VALUES (?, ?, ?, ?)").run(doc.id, person.id, days, new Date().toISOString());
        sent += 1;
      }
    }
  }
  return sent;
}

async function managersFor(db, contractorId) {
  return await db.prepare(`SELECT DISTINCT users.id, users.email FROM users
    JOIN jobs ON jobs.organisation_id = users.organisation_id
    JOIN quotes ON quotes.job_id = jobs.id
    WHERE quotes.contractor_user_id = ? AND users.role IN ('building_manager', 'oc_manager', 'property_manager')`).all(contractorId);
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
  return {
    id: row.id,
    kind: row.kind,
    filename: row.original_name,
    expiry: row.expiry_on,
    licenceNumber: row.licence_number,
    declaredAt: row.declared_at,
    suggestedExpiry: row.suggested_expiry,
    suggestedNumber: row.suggested_number,
    suggestedKind: row.suggested_kind,
    badge: "Documents checked (self-declared)"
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

