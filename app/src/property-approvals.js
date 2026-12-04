import { audit } from "./db.js";
import { newId } from "./ids.js";
import { saveObject, readObject } from "./storage.js";
import { dataUrlByteLength } from "./upload-limits.js";

const PROPERTY_MANAGER = "property_manager";

export async function ownerAuthorityForQuote(db, building, jobId, quoteId, quoteCents) {
  const limit = building.owner_standing_limit_cents;
  const rows = await db.prepare(
    `SELECT * FROM property_owner_approvals WHERE building_id = ? AND status = 'received'
     AND (job_id = ? OR job_id = '')
     ORDER BY approved_on DESC, created_at DESC`
  ).all(building.id, jobId);
  for (const row of rows) {
    if (row.quote_id && row.quote_id !== quoteId) continue;
    if (row.approved_amount_cents != null && row.approved_amount_cents >= quoteCents) return { ok: true, source: "record", approvalId: row.id };
  }
  if (limit != null && limit > 0 && quoteCents <= limit) return { ok: true, source: "standing_limit", limitCents: limit };
  return { ok: false, limitCents: limit, needRecord: true };
}

export function registerPropertyApprovalRoutes(app, { db, config, sendError, requireUser, requireJson }) {
  app.get("/api/buildings/:id/owner-approvals", requireUser, async (req, res) => {
    if (req.user.role !== PROPERTY_MANAGER) return sendError(res, 403, "Only a property manager can view owner approvals.");
    const building = await db.prepare(`SELECT buildings.* FROM buildings
      JOIN building_assignments ON building_assignments.building_id = buildings.id
      WHERE buildings.id = ? AND buildings.organisation_id = ? AND building_assignments.user_id = ?`)
      .get(req.params.id, req.user.organisation_id, req.user.id);
    if (!building) return sendError(res, 404, "That property is not on your account.");
    if (building.world !== "private") return sendError(res, 400, "Owner approvals are for a private property.");
    const rows = await db.prepare(
      "SELECT * FROM property_owner_approvals WHERE building_id = ? ORDER BY created_at DESC"
    ).all(building.id);
    res.json({
      buildingId: building.id,
      ownerStandingLimitCents: building.owner_standing_limit_cents,
      approvals: rows.map(row => ({
        id: row.id,
        jobId: row.job_id || "",
        quoteId: row.quote_id || "",
        status: row.status,
        approvedAmountCents: row.approved_amount_cents,
        approvedOn: row.approved_on || "",
        note: row.note || "",
        evidenceName: row.evidence_name || "",
        createdAt: row.created_at
      }))
    });
  });

  app.post("/api/buildings/:id/owner-approvals", requireJson, requireUser, async (req, res) => {
    if (req.user.role !== PROPERTY_MANAGER) return sendError(res, 403, "Only a property manager can record owner approval.");
    const building = await db.prepare(`SELECT buildings.* FROM buildings
      JOIN building_assignments ON building_assignments.building_id = buildings.id
      WHERE buildings.id = ? AND buildings.organisation_id = ? AND building_assignments.user_id = ?`)
      .get(req.params.id, req.user.organisation_id, req.user.id);
    if (!building) return sendError(res, 404, "That property is not on your account.");
    if (building.world !== "private") return sendError(res, 400, "Owner approvals are for a private property.");
    const status = String(req.body?.status || "");
    if (!["requested", "received", "declined"].includes(status)) return sendError(res, 400, "Choose requested, received or declined.");
    const jobId = String(req.body?.jobId || "").trim();
    const quoteId = String(req.body?.quoteId || "").trim();
    if (jobId) {
      const job = await db.prepare("SELECT id FROM jobs WHERE id = ? AND building_id = ? AND organisation_id = ?").get(jobId, building.id, req.user.organisation_id);
      if (!job) return sendError(res, 400, "That job is not on this property.");
    }
    let approvedCents = null;
    if (status === "received") {
      approvedCents = Math.round(Number(req.body?.approvedAmount) * 100);
      if (!approvedCents || approvedCents <= 0) return sendError(res, 400, "Add the approved amount.");
    }
    const approvedOn = String(req.body?.approvedOn || "").slice(0, 10);
    if (status === "received" && !/^\d{4}-\d{2}-\d{2}$/.test(approvedOn)) return sendError(res, 400, "Add the approval date.");
    const id = newId();
    const now = new Date().toISOString();
    let evidenceName = "";
    let evidenceKey = "";
    const raw = req.body?.evidenceData;
    if (raw && req.body?.evidenceName) {
      if (dataUrlByteLength(String(raw)) > 4 * 1024 * 1024) return sendError(res, 400, "Keep the evidence file under 4 MB.");
      const data = String(raw).includes(",") ? Buffer.from(String(raw).split(",")[1], "base64") : Buffer.from(String(raw), "base64");
      evidenceName = String(req.body.evidenceName).slice(0, 200);
      evidenceKey = id + "-" + evidenceName.replace(/[^\w.-]+/g, "_");
      await saveObject(config, "document", evidenceKey, data, "application/octet-stream");
    } else if (status === "received") {
      return sendError(res, 400, "Attach the owner’s approval evidence.");
    }
    await db.prepare(`INSERT INTO property_owner_approvals (
      id, organisation_id, building_id, job_id, quote_id, status, approved_amount_cents,
      approved_on, note, evidence_key, evidence_name, created_by, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, req.user.organisation_id, building.id, jobId, quoteId, status, approvedCents,
      approvedOn, String(req.body?.note || "").slice(0, 1000), evidenceKey, evidenceName, req.user.id, now
    );
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "property.owner_approval_recorded", subjectType: "property_owner_approval", subjectId: id, detail: { status, jobId } });
    res.status(201).json({ id, status });
  });

  app.get("/api/property-owner-approvals/:id/evidence", requireUser, async (req, res) => {
    const row = await db.prepare("SELECT * FROM property_owner_approvals WHERE id = ?").get(req.params.id);
    if (!row || row.organisation_id !== req.user.organisation_id) return sendError(res, 404, "That evidence is not on your account.");
    if (req.user.role !== PROPERTY_MANAGER) return sendError(res, 403, "Only the property manager can open this evidence.");
    if (!row.evidence_key) return sendError(res, 404, "No file was saved.");
    const file = await readObject(config, "document", row.evidence_key);
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Disposition", `attachment; filename="${row.evidence_name || "approval-evidence"}"`);
    res.send(file);
  });

  app.patch("/api/buildings/:id/owner-standing-limit", requireJson, requireUser, async (req, res) => {
    if (req.user.role !== PROPERTY_MANAGER) return sendError(res, 403, "Only a property manager can set the owner’s standing limit.");
    const building = await db.prepare(`SELECT buildings.* FROM buildings
      JOIN building_assignments ON building_assignments.building_id = buildings.id
      WHERE buildings.id = ? AND buildings.organisation_id = ? AND building_assignments.user_id = ?`)
      .get(req.params.id, req.user.organisation_id, req.user.id);
    if (!building) return sendError(res, 404, "That property is not on your account.");
    if (building.world !== "private") return sendError(res, 400, "The standing limit is for a private property.");
    if (req.body?.ownerStandingLimit == null || req.body?.ownerStandingLimit === "") {
      await db.prepare("UPDATE buildings SET owner_standing_limit_cents = NULL WHERE id = ?").run(building.id);
      return res.json({ ownerStandingLimitCents: null });
    }
    const dollars = Number(req.body.ownerStandingLimit);
    if (!Number.isFinite(dollars) || dollars <= 0) return sendError(res, 400, "Add a positive limit from the management agreement, or leave it blank.");
    const cents = Math.round(dollars * 100);
    await db.prepare("UPDATE buildings SET owner_standing_limit_cents = ? WHERE id = ?").run(cents, building.id);
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "property.standing_limit_set", subjectType: "building", subjectId: building.id, detail: { cents } });
    res.json({ ownerStandingLimitCents: cents });
  });
}

export async function approvalLinesForJobReport(db, buildingId, jobId) {
  const rows = await db.prepare(
    "SELECT * FROM property_owner_approvals WHERE building_id = ? AND (job_id = ? OR job_id = '') ORDER BY created_at"
  ).all(buildingId, jobId);
  if (!rows.length) return ["Owner approval: no record in the app for this job."];
  return rows.map(row => {
    const amount = row.approved_amount_cents != null ? `$${(row.approved_amount_cents / 100).toFixed(2)}` : "not set";
    return `Owner approval (${row.status}): ${amount}${row.approved_on ? " on " + row.approved_on : ""}${row.note ? " — " + row.note : ""}`;
  });
}