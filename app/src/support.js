import { audit } from "./db.js";
import { emailOk, newId, normalEmail } from "./ids.js";
import { takeNumber } from "./job-papers.js";
import { helpContent, supportEmail } from "./notify.js";
import { saveObject } from "./storage.js";
import { APP_NAME } from "./branding.js";
import { dataUrlByteLength, MAX_UPLOAD_JSON_BYTES } from "./upload-limits.js";

const CATEGORIES = new Set(["technical", "account", "verification", "payment", "general", "feature_idea"]);
const USER_ROLES = new Set(["building_manager", "oc_manager", "property_manager", "contractor"]);

function ownerInbox(config) {
  return config.owner?.email || supportEmail(config);
}

function looksSensitive(text) {
  const value = String(text || "").toLowerCase();
  if (/password|card number|cvv|cvc|pan\b|credit card/.test(value)) return true;
  if (/\b\d{13,19}\b/.test(value.replace(/\s/g, ""))) return true;
  return false;
}

async function sendOwnerNotice(mail, config, enquiry, user) {
  const to = ownerInbox(config);
  const text = [
    `Support enquiry ${enquiry.reference_number}`,
    `From: ${user.name} (${user.email}) · ${user.role}`,
    `Category: ${enquiry.category}`,
    "",
    enquiry.description,
    "",
    enquiry.attachment_name ? `Attachment: ${enquiry.attachment_name}` : "No attachment.",
    "",
    "Open the owner dashboard to mark it resolved. Never ask the user for passwords or card details."
  ].join("\n");
  return mail.send({ to, subject: `${APP_NAME} support ${enquiry.reference_number}`, text });
}

async function sendUserAck(mail, enquiry, user) {
  const text = [
    `Hello ${user.name},`,
    "",
    `We saved your message as ${enquiry.reference_number}.`,
    `Category: ${enquiry.category.replace("_", " ")}.`,
    "",
    "Payment disputes are still handled through the existing dispute process in the app, not through this form.",
    "",
    `If you need to add more detail, quote ${enquiry.reference_number} in a reply to ${supportEmail({})}.`,
    "",
    APP_NAME
  ].join("\n");
  return mail.send({ to: user.email, subject: `We received your message (${enquiry.reference_number})`, text });
}

export async function deliverSupportEmails(db, mail, config, enquiryId) {
  const row = await db.prepare("SELECT * FROM support_enquiries WHERE id = ?").get(enquiryId);
  if (!row) return;
  const user = await db.prepare("SELECT id, email, name, role FROM users WHERE id = ?").get(row.user_id);
  if (!user) return;
  const now = new Date().toISOString();
  if (row.owner_email_status !== "sent") {
    const delivery = await sendOwnerNotice(mail, config, row, user);
    await db.prepare("UPDATE support_enquiries SET owner_email_status = ?, owner_email_last_at = ?, owner_email_error = ? WHERE id = ?").run(
      delivery.sent ? "sent" : "failed", now, delivery.sent ? "" : "Delivery failed.", row.id
    );
  }
  if (row.ack_email_status !== "sent") {
    const delivery = await sendUserAck(mail, row, user);
    await db.prepare("UPDATE support_enquiries SET ack_email_status = ?, ack_email_last_at = ?, ack_email_error = ? WHERE id = ?").run(
      delivery.sent ? "sent" : "failed", now, delivery.sent ? "" : "Delivery failed.", row.id
    );
  }
}

export async function retryFailedSupportEmails(db, mail, config) {
  const rows = await db.prepare(
    `SELECT id FROM support_enquiries WHERE status = 'open' AND (owner_email_status = 'failed' OR ack_email_status = 'failed') ORDER BY created_at LIMIT 20`
  ).all();
  for (const row of rows) await deliverSupportEmails(db, mail, config, row.id);
  return rows.length;
}

export function registerSupportRoutes(app, { db, config, mail, sendError, requireUser, requireJson }) {
  app.get("/api/help", (_req, res) => {
    res.json(helpContent(config));
  });

  app.post("/api/support-enquiries", requireJson, requireUser, async (req, res) => {
    if (!USER_ROLES.has(req.user.role)) return sendError(res, 403, "This form is for managers and contractors.");
    const category = String(req.body?.category || "").toLowerCase().replace(/ /g, "_");
    if (!CATEGORIES.has(category)) return sendError(res, 400, "Choose a category.");
    const description = String(req.body?.description || "").trim();
    if (description.length < 10) return sendError(res, 400, "Add a short description.");
    if (description.length > 4000) return sendError(res, 400, "Keep the description under 4,000 characters.");
    if (looksSensitive(description)) return sendError(res, 400, "Do not send passwords or card details. Use the dispute process for payment disputes.");
    const id = newId();
    const now = new Date().toISOString();
    const reference = await takeNumber(db, "support", "SUP-");
    let attachmentName = "";
    let attachmentKey = "";
    const raw = req.body?.attachment;
    if (raw && req.body?.attachmentName) {
      const bytes = dataUrlByteLength(String(raw));
      if (bytes > 2 * 1024 * 1024) return sendError(res, 400, "Keep the attachment under 2 MB.");
      if (bytes > MAX_UPLOAD_JSON_BYTES) return sendError(res, 400, "That attachment is too large.");
      const data = String(raw).includes(",") ? Buffer.from(String(raw).split(",")[1], "base64") : Buffer.from(String(raw), "base64");
      attachmentName = String(req.body.attachmentName).slice(0, 200);
      attachmentKey = id + "-" + attachmentName.replace(/[^\w.-]+/g, "_");
      await saveObject(config, "document", attachmentKey, data, "application/octet-stream");
    }
    await db.prepare(`INSERT INTO support_enquiries (
      id, reference_number, user_id, organisation_id, category, description,
      attachment_key, attachment_name, status, owner_email_status, ack_email_status,
      owner_email_error, ack_email_error, created_at, resolved_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', 'pending', 'pending', '', '', ?, '')`).run(
      id, reference, req.user.id, req.user.organisation_id, category, description,
      attachmentKey, attachmentName, now
    );
    await audit(db, {
      actorId: req.user.id,
      organisationId: req.user.organisation_id,
      action: "support.submitted",
      subjectType: "support_enquiry",
      subjectId: id,
      detail: { reference, category }
    });
    await deliverSupportEmails(db, mail, config, id);
    const saved = await db.prepare("SELECT reference_number, owner_email_status, ack_email_status FROM support_enquiries WHERE id = ?").get(id);
    res.status(201).json({
      reference: saved.reference_number,
      message: `Your message is saved as ${saved.reference_number}. We emailed you a copy if email is connected.`,
      ownerNotified: saved.owner_email_status === "sent",
      acknowledgementSent: saved.ack_email_status === "sent"
    });
  });

  app.get("/api/owner/support-enquiries", requireUser, async (req, res) => {
    if (req.user.role !== "platform_owner") return sendError(res, 403, "Only the platform owner can open support enquiries.");
    const status = String(req.query.status || "open");
    let rows = await db.prepare(`SELECT support_enquiries.*, users.name AS user_name, users.email AS user_email, users.role AS user_role
      FROM support_enquiries JOIN users ON users.id = support_enquiries.user_id
      ORDER BY created_at DESC LIMIT 200`).all();
    if (status === "open" || status === "resolved") rows = rows.filter(row => row.status === status);
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "owner.support_list_viewed", subjectType: "owner", subjectId: req.user.id, detail: { status } });
    res.json({
      enquiries: rows.map(row => ({
        id: row.id,
        reference: row.reference_number,
        category: row.category,
        description: row.description,
        status: row.status,
        createdAt: row.created_at,
        resolvedAt: row.resolved_at,
        userName: row.user_name,
        userEmail: row.user_email,
        userRole: row.user_role,
        ownerEmailStatus: row.owner_email_status,
        ackEmailStatus: row.ack_email_status,
        attachmentName: row.attachment_name || ""
      }))
    });
  });

  app.post("/api/owner/support-enquiries/:id/resolve", requireJson, requireUser, async (req, res) => {
    if (req.user.role !== "platform_owner") return sendError(res, 403, "Only the platform owner can resolve enquiries.");
    const row = await db.prepare("SELECT * FROM support_enquiries WHERE id = ?").get(req.params.id);
    if (!row) return sendError(res, 404, "That enquiry was not found.");
    const now = new Date().toISOString();
    await db.prepare("UPDATE support_enquiries SET status = 'resolved', resolved_at = ? WHERE id = ?").run(now, row.id);
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "owner.support_resolved", subjectType: "support_enquiry", subjectId: row.id, detail: {} });
    res.json({ ok: true, reference: row.reference_number });
  });
}