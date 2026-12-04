import { audit } from "./db.js";
import { newId } from "./ids.js";
import { feePercentForJob, moneySettings } from "./payments.js";
import { feeOfCents, gstInCents } from "./rules.js";
import { saveObject, readObject } from "./storage.js";
import { APP_NAME } from "./branding.js";
import { MAX_UPLOAD_BYTES, dataUrlByteLength } from "./upload-limits.js";
import { sendPdf } from "./pdf-export.js";

const MANAGER = new Set(["building_manager", "oc_manager", "property_manager"]);

export async function takeNumber(db, name, prefix) {
  await db.prepare("INSERT INTO number_counters (name, next_value) VALUES (?, 1) ON CONFLICT(name) DO NOTHING").run(name);
  const row = await db.prepare("SELECT next_value FROM number_counters WHERE name = ?").get(name);
  await db.prepare("UPDATE number_counters SET next_value = ? WHERE name = ?").run(row.next_value + 1, name);
  return prefix + String(row.next_value).padStart(4, "0");
}

export function registerJobPaperRoutes(app, { db, config, sendError, requireUser, requireJson }) {
  app.post("/api/jobs/:id/variations", requireJson, requireUser, async (req, res) => {
    const job = await booked(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not booked to you.");
    if (!job.work_order || job.stage === "open") return sendError(res, 400, "Extra work can be requested after a work order is issued.");
    const amount = Math.round(Number(req.body?.amount) * 100);
    const reason = String(req.body?.reason || "").trim().slice(0, 300);
    if (!amount || amount <= 0) return sendError(res, 400, "Add the extra amount.");
    if (reason.length < 3) return sendError(res, 400, "Say what the extra work is.");
    const count = (await db.prepare("SELECT COUNT(*) AS n FROM job_variations WHERE job_id = ?").get(job.id)).n + 1;
    const number = job.work_order + "-V" + count;
    const id = newId();
    await db.prepare("INSERT INTO job_variations (id, job_id, number, amount_cents, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      id, job.id, number, amount, reason, new Date().toISOString()
    );
    await addEvent(db, job.id, req.user.name, "Asked for extra work " + number + ".");
    res.status(201).json({ id, number, status: "requested" });
  });

  app.post("/api/jobs/:id/variations/:variationId/approve", requireJson, requireUser, async (req, res) => {
    const job = await managed(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not on your account.");
    const row = await variation(db, job.id, req.params.variationId, "requested");
    if (!row) return sendError(res, 404, "That extra work is not waiting.");
    await db.prepare("UPDATE job_variations SET status = 'approved', decided_at = ? WHERE id = ?").run(new Date().toISOString(), row.id);
    await db.prepare("UPDATE jobs SET approved_cents = COALESCE(approved_cents, 0) + ? WHERE id = ?").run(row.amount_cents, job.id);
    await addEvent(db, job.id, req.user.name, "Approved extra work " + row.number + ".");
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "variation.approved", subjectType: "variation", subjectId: row.id, detail: { number: row.number } });
    res.json({ status: "approved", number: row.number, agreedCents: (job.approved_cents || 0) + row.amount_cents });
  });

  app.post("/api/jobs/:id/variations/:variationId/decline", requireJson, requireUser, async (req, res) => {
    const job = await managed(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not on your account.");
    const row = await variation(db, job.id, req.params.variationId, "requested");
    if (!row) return sendError(res, 404, "That extra work is not waiting.");
    const reason = String(req.body?.reason || "").trim().slice(0, 200);
    if (reason.length < 3) return sendError(res, 400, "Say why you are declining the extra work.");
    await db.prepare("UPDATE job_variations SET status = 'declined', decline_reason = ?, decided_at = ? WHERE id = ?").run(reason, new Date().toISOString(), row.id);
    await addEvent(db, job.id, req.user.name, "Declined extra work " + row.number + ".");
    res.json({ status: "declined", number: row.number });
  });

  app.post("/api/jobs/:id/invoice-file", requireJson, requireUser, async (req, res) => {
    const job = await booked(db, req.user, req.params.id);
    if (!job || !job.work_order) return sendError(res, 404, "That job is not booked to you.");
    const number = String(req.body?.number || "").trim().slice(0, 40);
    const amount = Math.round(Number(req.body?.amount) * 100);
    if (number.length < 2) return sendError(res, 400, "Add the invoice number.");
    if (!amount || amount <= 0) return sendError(res, 400, "Add the invoice amount.");
    const file = await storeFile(config, req.body?.data, req.body?.fileName);
    if (file.error) return sendError(res, 400, file.error);
    const id = newId();
    const held = amount > (job.approved_cents || 0);
    await db.prepare(`INSERT INTO job_invoices (id, job_id, number, amount_cents, gst, status, stored_name, original_name, content_type, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, job.id, number, amount, req.body?.gst === false ? 0 : 1, held ? "held" : "received",
      file.name, file.original, file.type, new Date().toISOString()
    );
    await addEvent(db, job.id, req.user.name, "Invoice " + number + " uploaded" + (held ? ". It is above the agreed price, so it is held." : "."));
    res.status(201).json({ id, number, status: held ? "held" : "received", held });
  });

  app.post("/api/jobs/:id/invoices/:invoiceId/return", requireJson, requireUser, async (req, res) => {
    return await decideInvoice(db, req, res, sendError, "returned", "Sent the invoice back to be corrected.");
  });

  app.post("/api/jobs/:id/invoices/:invoiceId/reject", requireJson, requireUser, async (req, res) => {
    return await decideInvoice(db, req, res, sendError, "rejected", "Rejected the invoice.");
  });

  app.get("/api/jobs/:id/invoices/:invoiceId/file", requireUser, async (req, res) => {
    const job = await seen(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not on your account.");
    const row = await db.prepare("SELECT * FROM job_invoices WHERE id = ? AND job_id = ?").get(req.params.invoiceId, job.id);
    if (!row || !row.stored_name) return sendError(res, 404, "That invoice file is not stored.");
    const bytes = await readObject(config, "photo", row.stored_name);
    if (!bytes) return sendError(res, 404, "That invoice file is no longer stored.");
    res.setHeader("Content-Type", row.content_type || "application/octet-stream");
    res.send(bytes);
  });

  app.get("/api/jobs/:id/documents/variation/:variationId", requireUser, async (req, res) => {
    const job = await seen(db, req.user, req.params.id);
    const row = job && await db.prepare("SELECT * FROM job_variations WHERE id = ? AND job_id = ?").get(req.params.variationId, job.id);
    if (!row) return sendError(res, 404, "That extra work is not on this job.");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(variationPage(db, job, row));
  });

  for (const kind of ["work-order", "quote", "invoice", "fee"]) {
    app.get("/api/jobs/:id/documents/" + kind + ".pdf", requireUser, async (req, res) => {
      const job = await seen(db, req.user, req.params.id);
      if (!job || !job.work_order) return sendError(res, 404, "That job has no work order yet.");
      if (req.user.role === "contractor" && kind === "fee" && job.contractor_user_id !== req.user.id) {
        return sendError(res, 403, "The fee invoice goes to the contractor only.");
      }
      if (kind === "fee" && req.user.role !== "contractor" && req.user.role !== "platform_owner") {
        return sendError(res, 403, "The fee invoice goes to the contractor only.");
      }
      const lines = await documentLines(db, config, job, kind);
      if (!lines) return sendError(res, 404, "That document is not available.");
      sendPdf(res, lines, kind + "-" + job.work_order + ".pdf");
    });
  }

  app.get("/api/jobs/:id/documents/:kind", requireUser, async (req, res) => {
    const job = await seen(db, req.user, req.params.id);
    if (!job || !job.work_order) return sendError(res, 404, "That job has no work order yet.");
    const kind = req.params.kind;
    const page = kind === "work-order" ? await workOrderPage(db, job)
      : kind === "quote" ? await quotePage(db, job)
        : kind === "invoice" ? await invoicePage(db, job)
          : kind === "fee" ? await feePage(db, config, job, req.user)
            : null;
    if (!page) return sendError(res, 404, "That document is not available.");
    if (req.user.role === "contractor" && kind === "fee" && job.contractor_user_id !== req.user.id) {
      return sendError(res, 403, "The fee invoice goes to the contractor only.");
    }
    if (kind === "fee" && req.user.role !== "contractor" && req.user.role !== "platform_owner") {
      return sendError(res, 403, "The fee invoice goes to the contractor only.");
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(page);
  });
}

async function decideInvoice(db, req, res, sendError, status, event) {
  const job = await managed(db, req.user, req.params.id);
  if (!job) return sendError(res, 404, "That job is not on your account.");
  const row = await db.prepare("SELECT * FROM job_invoices WHERE id = ? AND job_id = ?").get(req.params.invoiceId, job.id);
  if (!row || (row.status !== "received" && row.status !== "held")) return sendError(res, 404, "That invoice is not waiting for a decision.");
  const reason = String(req.body?.reason || "").trim().slice(0, 300);
  if (reason.length < 3) return sendError(res, 400, "Say why the invoice needs to change.");
  await db.prepare("UPDATE job_invoices SET status = ?, return_reason = ? WHERE id = ?").run(status, reason, row.id);
  await addEvent(db, job.id, req.user.name, event + " " + row.number + ": " + reason);
  await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "invoice." + status, subjectType: "invoice", subjectId: row.id, detail: { reason } });
  res.json({ status, number: row.number });
}

async function storeFile(config, data, fileName) {
  const original = String(fileName || "invoice").slice(0, 80);
  if (typeof data !== "string" || !data.startsWith("data:")) return { error: "Upload the invoice file." };
  const match = /^data:([^;]+);base64,([A-Za-z0-9+/=]+)$/.exec(data);
  if (!match) return { error: "That file could not be read." };
  const bytes = Buffer.from(match[2], "base64");
  if (!bytes.length) return { error: "That file is empty or too large." };
  if (typeof data === "string" && data.startsWith("data:") && dataUrlByteLength(data) > MAX_UPLOAD_BYTES) {
    return { error: "That file is empty or too large." };
  }
  if (bytes.length > MAX_UPLOAD_BYTES) return { error: "That file is empty or too large." };
  const id = newId();
  const name = "invoice-" + id;
  await saveObject(config, "photo", name, bytes, match[1]);
  return { name, original, type: match[1] };
}

async function booked(db, user, id) {
  if (user.role !== "contractor") return null;
  const job = await db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
  return job && job.contractor_user_id === user.id ? job : null;
}

async function managed(db, user, id) {
  if (!MANAGER.has(user.role)) return null;
  const job = await db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
  if (!job || job.organisation_id !== user.organisation_id) return null;
  const assigned = await db.prepare("SELECT 1 AS ok FROM building_assignments WHERE user_id = ? AND building_id = ?").get(user.id, job.building_id);
  return assigned ? job : null;
}

async function seen(db, user, id) {
  return await booked(db, user, id) || await managed(db, user, id);
}

async function variation(db, jobId, id, status) {
  return await db.prepare("SELECT * FROM job_variations WHERE id = ? AND job_id = ? AND status = ?").get(id, jobId, status);
}

async function addEvent(db, jobId, actor, body) {
  await db.prepare("INSERT INTO job_events (job_id, at, actor_name, body) VALUES (?, ?, ?, ?)").run(jobId, new Date().toISOString(), actor, body);
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

function money(cents) {
  return "A$" + (Number(cents || 0) / 100).toFixed(2);
}

function page(title, body) {
  return `<!DOCTYPE html><html lang="en-AU"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font:16px/1.5 "Plus Jakarta Sans",system-ui,sans-serif;color:#0B1F44;margin:32px;max-width:720px}h1{font-size:28px}h2{font-size:18px;margin-top:24px}p{margin:6px 0}.muted{color:#3E4C63}button{min-height:44px;padding:8px 16px;border-radius:10px;border:1px solid #D5DDE6;background:#fff;font:inherit}@media print{button{display:none}}</style></head>
<body>${body}<p><button type="button" onclick="print()">Print or save as PDF</button></p></body></html>`;
}

async function workOrderPage(db, job) {
  const building = await db.prepare("SELECT * FROM buildings WHERE id = ?").get(job.building_id);
  const contractor = await db.prepare("SELECT * FROM users WHERE id = ?").get(job.contractor_user_id);
  const quote = await db.prepare("SELECT * FROM quotes WHERE id = ?").get(job.awarded_quote_id);
  const extras = await db.prepare("SELECT * FROM job_variations WHERE job_id = ? AND status = 'approved'").all(job.id);
  const scope = JSON.parse(quote?.scope || "[]").map(item => "<li>" + esc(item) + "</li>").join("");
  const extraLines = extras.map(row => "<p>Extra " + esc(row.number) + ": " + money(row.amount_cents) + " — " + esc(row.reason) + "</p>").join("");
  return page("Work order " + job.work_order, `<p class="muted">Work order</p><h1>${esc(job.work_order)}</h1>
<h2>To</h2><p>${esc(contractor?.name || "")}</p><h2>Site</h2><p>${esc(building.name)}<br>${esc(building.street_number)} ${esc(building.street)}, ${esc(building.suburb)}</p><p>${esc(job.area)}</p>
<h2>The job</h2><p><strong>${esc(job.title)}</strong></p><p>${esc(job.instructions)}</p><ul>${scope}</ul>${extraLines}
<p>Agreed price ${money(job.approved_cents)}</p><p>Quote ${esc(quote?.quote_number || "")}</p>
<p class="muted">Managers and contractors open this work order from the job. The quote and invoice use the same details.</p>
<p class="muted">Send your tax invoice for this work order through ${APP_NAME}. The amount should match the agreed price.</p>`);
}

async function quotePage(db, job) {
  const quote = await db.prepare("SELECT * FROM quotes WHERE id = ?").get(job.awarded_quote_id);
  const contractor = await db.prepare("SELECT * FROM users WHERE id = ?").get(quote?.contractor_user_id);
  const scope = JSON.parse(quote?.scope || "[]").map(item => "<li>" + esc(item) + "</li>").join("");
  return page("Quote " + (quote?.quote_number || ""), `<p class="muted">Quote</p><h1>${esc(quote?.quote_number || "Quote")}</h1>
<p>From ${esc(contractor?.name || "")}</p><p><strong>${esc(job.title)}</strong></p><ul>${scope}</ul><p>Total ${money(quote?.price_cents)}</p>
<p class="muted">Managers and contractors open this quote from the job. If it is approved, the work order and invoice use the same details.</p>`);
}

function variationPage(db, job, row) {
  return page(row.number, `<p class="muted">Extra work</p><h1>${esc(row.number)}</h1><p>${esc(job.title)} · ${esc(job.work_order)}</p>
<p>${esc(row.reason)}</p><p>Amount ${money(row.amount_cents)}</p><p>Status ${esc(row.status)}</p>${row.decline_reason ? "<p>Declined: " + esc(row.decline_reason) + "</p>" : ""}`);
}

async function invoicePage(db, job) {
  const row = await db.prepare("SELECT * FROM job_invoices WHERE job_id = ? AND status != 'returned' ORDER BY created_at DESC LIMIT 1").get(job.id)
    || await db.prepare("SELECT * FROM job_invoices WHERE job_id = ? ORDER BY created_at DESC LIMIT 1").get(job.id);
  if (!row) return null;
  const gstBlock = row.gst
    ? `<p>GST included: ${money(gstInCents(row.amount_cents))}</p><p><strong>Tax invoice</strong> from the contractor.</p>`
    : "<p>No GST shown on this invoice.</p>";
  return page((row.gst ? "Tax invoice " : "Invoice ") + row.number, `<p class="muted">${row.gst ? "Tax invoice" : "Invoice"}</p><h1>${esc(row.number)}</h1>
<p>${esc(job.title)} · ${esc(job.work_order)}</p><p>Amount ${money(row.amount_cents)}</p>${gstBlock}<p>Status ${esc(row.status)}</p>
<p>File ${esc(row.original_name || "uploaded invoice")}</p>${row.return_reason ? "<p>" + esc(row.return_reason) + "</p>" : ""}
<p class="muted">Managers and contractors open this invoice from the job. The uploaded file is stored with the job. This page is the printable copy.</p>`);
}

async function feePage(db, config, job) {
  const settings = await moneySettings(db, config);
  const commissionPercent = await feePercentForJob(db, job, settings);
  const fee = feeOfCents(job.approved_cents || 0, commissionPercent, settings.gstOnFee);
  const number = "TS-" + String(job.work_order || "").replace(/^WO-/, "");
  const gstLine = settings.gstOnFee
    ? `<p>GST on the fee ${money(fee.gst)}. This is a tax invoice.</p>`
    : "<p>GST on the fee: not charged. The platform is not registered for GST, so this is not a tax invoice yet.</p>";
  return page(number, `<p class="muted">${APP_NAME}</p><h1>${settings.gstOnFee ? "Tax invoice" : "Invoice"} ${esc(number)}</h1>
<p>Platform fee on ${esc(job.work_order)}</p><p>${esc(job.title)}</p>
<p>Agreed price ${money(job.approved_cents)}</p><p>Platform fee (${commissionPercent}%) ${money(fee.fee)}</p>
${gstLine}
<p>The fee is taken from the contractor’s payout. The manager does not receive this invoice and pays no fee.</p>`);
}

async function documentLines(db, config, job, kind) {
  if (kind === "work-order") return await workOrderLines(db, job);
  if (kind === "quote") return await quoteLines(db, job);
  if (kind === "invoice") return await invoiceLines(db, job);
  if (kind === "fee") return await feeLines(db, config, job);
  return null;
}

async function workOrderLines(db, job) {
  const building = await db.prepare("SELECT * FROM buildings WHERE id = ?").get(job.building_id);
  const contractor = await db.prepare("SELECT * FROM users WHERE id = ?").get(job.contractor_user_id);
  const quote = await db.prepare("SELECT * FROM quotes WHERE id = ?").get(job.awarded_quote_id);
  const scope = JSON.parse(quote?.scope || "[]");
  const extras = await db.prepare("SELECT * FROM job_variations WHERE job_id = ? AND status = 'approved'").all(job.id);
  const lines = [
    "Work order " + job.work_order,
    "To: " + (contractor?.name || ""),
    "Site: " + [building.name, building.street_number, building.street, building.suburb].filter(Boolean).join(" "),
    "Area: " + (job.area || ""),
    "Job: " + job.title,
    job.instructions || ""
  ];
  scope.forEach(item => lines.push("- " + item));
  extras.forEach(row => lines.push("Extra " + row.number + ": " + money(row.amount_cents) + " — " + row.reason));
  lines.push("Agreed price " + money(job.approved_cents), "Quote " + (quote?.quote_number || ""));
  return lines;
}

async function quoteLines(db, job) {
  const quote = await db.prepare("SELECT * FROM quotes WHERE id = ?").get(job.awarded_quote_id);
  if (!quote) return null;
  const contractor = await db.prepare("SELECT * FROM users WHERE id = ?").get(quote.contractor_user_id);
  const scope = JSON.parse(quote.scope || "[]");
  const lines = [
    "Quote " + (quote.quote_number || ""),
    "From: " + (contractor?.name || ""),
    "Job: " + job.title,
    "Total " + money(quote.price_cents)
  ];
  scope.forEach(item => lines.push("- " + item));
  return lines;
}

async function invoiceLines(db, job) {
  const row = await db.prepare("SELECT * FROM job_invoices WHERE job_id = ? AND status != 'returned' ORDER BY created_at DESC LIMIT 1").get(job.id)
    || await db.prepare("SELECT * FROM job_invoices WHERE job_id = ? ORDER BY created_at DESC LIMIT 1").get(job.id);
  if (!row) return null;
  return [
    "Invoice " + row.number,
    job.title + " · " + job.work_order,
    "Amount " + money(row.amount_cents),
    "Status " + row.status,
    "File " + (row.original_name || "uploaded invoice"),
    row.return_reason || ""
  ].filter(Boolean);
}

async function feeLines(db, config, job) {
  const settings = await moneySettings(db, config);
  const commissionPercent = await feePercentForJob(db, job, settings);
  const fee = feeOfCents(job.approved_cents || 0, commissionPercent, settings.gstOnFee);
  const number = "TS-" + String(job.work_order || "").replace(/^WO-/, "");
  const lines = [
    settings.gstOnFee ? "Tax invoice " + number : "Invoice " + number,
    "Platform fee on " + job.work_order,
    job.title,
    "Agreed price " + money(job.approved_cents),
    "Platform fee (" + commissionPercent + "%) " + money(fee.fee)
  ];
  lines.push(settings.gstOnFee ? "GST on the fee " + money(fee.gst) : "GST on the fee: not charged");
  return lines;
}
