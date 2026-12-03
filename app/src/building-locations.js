import { audit } from "./db.js";
import { newId } from "./ids.js";

const MANAGER = new Set(["building_manager", "oc_manager", "property_manager"]);

async function managedBuilding(db, user, id) {
  if (!MANAGER.has(user.role)) return null;
  return await db.prepare(`SELECT buildings.* FROM buildings
    JOIN building_assignments ON building_assignments.building_id = buildings.id
    WHERE buildings.id = ? AND buildings.organisation_id = ? AND building_assignments.user_id = ? AND buildings.archived = 0`).get(id, user.organisation_id, user.id);
}

function publicLocation(row) {
  return {
    id: row.id,
    buildingId: row.building_id,
    name: row.name,
    archived: !!row.archived_at,
    archivedAt: row.archived_at || "",
    createdAt: row.created_at
  };
}

export function registerBuildingLocationRoutes(app, { db, sendError, requireUser, requireJson }) {
  app.get("/api/buildings/:id/locations", requireUser, async (req, res) => {
    const building = await managedBuilding(db, req.user, req.params.id);
    if (!building) return sendError(res, 404, "That building is not on your account.");
    const rows = await db.prepare("SELECT * FROM building_locations WHERE building_id = ? AND organisation_id = ? ORDER BY archived_at, name").all(building.id, req.user.organisation_id);
    res.json({ locations: rows.map(publicLocation) });
  });

  app.post("/api/buildings/:id/locations", requireJson, requireUser, async (req, res) => {
    const building = await managedBuilding(db, req.user, req.params.id);
    if (!building) return sendError(res, 404, "That building is not on your account.");
    const name = String(req.body?.name || "").trim();
    if (name.length < 2) return sendError(res, 400, "Add a name for the location.");
    const id = newId();
    const now = new Date().toISOString();
    await db.prepare(`INSERT INTO building_locations (id, building_id, organisation_id, name, archived_at, created_at)
      VALUES (?, ?, ?, ?, '', ?)`).run(id, building.id, req.user.organisation_id, name, now);
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "location.created", subjectType: "building_location", subjectId: id, detail: { buildingId: building.id, name } });
    res.status(201).json({ location: publicLocation(await db.prepare("SELECT * FROM building_locations WHERE id = ?").get(id)) });
  });

  app.patch("/api/buildings/:id/locations/:locationId", requireJson, requireUser, async (req, res) => {
    const building = await managedBuilding(db, req.user, req.params.id);
    if (!building) return sendError(res, 404, "That building is not on your account.");
    const row = await db.prepare("SELECT * FROM building_locations WHERE id = ? AND building_id = ? AND organisation_id = ?").get(req.params.locationId, building.id, req.user.organisation_id);
    if (!row) return sendError(res, 404, "That location is not on this building.");
    const name = req.body?.name != null ? String(req.body.name).trim() : row.name;
    if (name.length < 2) return sendError(res, 400, "Add a name for the location.");
    let archivedAt = row.archived_at;
    if (req.body?.archived === true) archivedAt = archivedAt || new Date().toISOString();
    if (req.body?.archived === false) archivedAt = "";
    await db.prepare("UPDATE building_locations SET name = ?, archived_at = ? WHERE id = ?").run(name, archivedAt, row.id);
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: archivedAt ? "location.archived" : "location.updated", subjectType: "building_location", subjectId: row.id, detail: { buildingId: building.id } });
    res.json({ location: publicLocation(await db.prepare("SELECT * FROM building_locations WHERE id = ?").get(row.id)) });
  });
}

export async function locationLabel(db, locationId) {
  if (!locationId) return "";
  const row = await db.prepare("SELECT name FROM building_locations WHERE id = ?").get(locationId);
  return row?.name || "";
}