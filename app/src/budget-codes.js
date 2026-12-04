import { audit } from "./db.js";
import { newId } from "./ids.js";

const MANAGER = new Set(["building_manager", "oc_manager", "property_manager"]);

async function managedBuilding(db, user, id) {
  if (!MANAGER.has(user.role)) return null;
  return await db.prepare(`SELECT buildings.* FROM buildings
    JOIN building_assignments ON building_assignments.building_id = buildings.id
    WHERE buildings.id = ? AND buildings.organisation_id = ? AND building_assignments.user_id = ? AND buildings.archived = 0`).get(id, user.organisation_id, user.id);
}

function publicCode(row) {
  return {
    id: row.id,
    buildingId: row.building_id,
    name: row.name,
    reference: row.reference || "",
    archived: !!row.archived_at,
    archivedAt: row.archived_at || "",
    createdAt: row.created_at
  };
}

export function registerBudgetCodeRoutes(app, { db, sendError, requireUser, requireJson }) {
  app.get("/api/buildings/:id/budget-codes", requireUser, async (req, res) => {
    const building = await managedBuilding(db, req.user, req.params.id);
    if (!building) return sendError(res, 404, "That building is not on your account.");
    const rows = await db.prepare("SELECT * FROM budget_codes WHERE building_id = ? AND organisation_id = ? ORDER BY archived_at, name").all(building.id, req.user.organisation_id);
    res.json({ codes: rows.map(publicCode) });
  });

  app.post("/api/buildings/:id/budget-codes", requireJson, requireUser, async (req, res) => {
    const building = await managedBuilding(db, req.user, req.params.id);
    if (!building) return sendError(res, 404, "That building is not on your account.");
    const name = String(req.body?.name || "").trim();
    const reference = String(req.body?.reference || "").trim().slice(0, 80);
    if (name.length < 2) return sendError(res, 400, "Add a name for the budget code.");
    const id = newId();
    const now = new Date().toISOString();
    await db.prepare(`INSERT INTO budget_codes (id, building_id, organisation_id, name, reference, archived_at, created_at)
      VALUES (?, ?, ?, ?, ?, '', ?)`).run(id, building.id, req.user.organisation_id, name, reference, now);
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "budget_code.created", subjectType: "budget_code", subjectId: id, detail: { buildingId: building.id, name } });
    res.status(201).json({ code: publicCode(await db.prepare("SELECT * FROM budget_codes WHERE id = ?").get(id)) });
  });

  app.patch("/api/buildings/:id/budget-codes/:codeId", requireJson, requireUser, async (req, res) => {
    const building = await managedBuilding(db, req.user, req.params.id);
    if (!building) return sendError(res, 404, "That building is not on your account.");
    const row = await db.prepare("SELECT * FROM budget_codes WHERE id = ? AND building_id = ? AND organisation_id = ?").get(req.params.codeId, building.id, req.user.organisation_id);
    if (!row) return sendError(res, 404, "That budget code is not on this building.");
    const name = req.body?.name != null ? String(req.body.name).trim() : row.name;
    const reference = req.body?.reference != null ? String(req.body.reference).trim().slice(0, 80) : row.reference;
    if (name.length < 2) return sendError(res, 400, "Add a name for the budget code.");
    let archivedAt = row.archived_at;
    if (req.body?.archived === true) archivedAt = archivedAt || new Date().toISOString();
    if (req.body?.archived === false) archivedAt = "";
    await db.prepare("UPDATE budget_codes SET name = ?, reference = ?, archived_at = ? WHERE id = ?").run(name, reference, archivedAt, row.id);
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: archivedAt ? "budget_code.archived" : "budget_code.updated", subjectType: "budget_code", subjectId: row.id, detail: { buildingId: building.id } });
    res.json({ code: publicCode(await db.prepare("SELECT * FROM budget_codes WHERE id = ?").get(row.id)) });
  });

  app.patch("/api/jobs/:id/budget-code", requireJson, requireUser, async (req, res) => {
    if (!MANAGER.has(req.user.role)) return sendError(res, 403, "Only a manager sets a budget code on a job.");
    const job = await db.prepare(`SELECT jobs.* FROM jobs
      JOIN building_assignments ON building_assignments.building_id = jobs.building_id
      WHERE jobs.id = ? AND jobs.organisation_id = ? AND building_assignments.user_id = ?`).get(req.params.id, req.user.organisation_id, req.user.id);
    if (!job) return sendError(res, 404, "That job is not on your account.");
    const codeId = String(req.body?.budgetCodeId || "").trim();
    if (!codeId) {
      await db.prepare("UPDATE jobs SET budget_code_id = '' WHERE id = ?").run(job.id);
      return res.json({ ok: true, budgetCodeId: "" });
    }
    const code = await db.prepare("SELECT * FROM budget_codes WHERE id = ? AND building_id = ? AND organisation_id = ?").get(codeId, job.building_id, req.user.organisation_id);
    if (!code) return sendError(res, 400, "That budget code is not on this building.");
    if (code.archived_at && job.budget_code_id !== code.id) return sendError(res, 400, "That budget code is archived. Unarchive it or pick another.");
    await db.prepare("UPDATE jobs SET budget_code_id = ? WHERE id = ?").run(code.id, job.id);
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "job.budget_code", subjectType: "job", subjectId: job.id, detail: { budgetCodeId: code.id } });
    res.json({ ok: true, budgetCodeId: code.id, code: publicCode(code) });
  });
}