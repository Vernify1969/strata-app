import { audit } from "./db.js";
import { newId } from "./ids.js";
import { saveObject, readObject } from "./storage.js";
import { withTransaction } from "./db-safety.js";
import { moneySettings } from "./payments.js";
import { canUseAssetRegister } from "./assets-access.js";
import { summarizeJobLedger } from "./budget-code-spend.js";
import { fileIsSafe } from "./documents.js";
import { EVIDENCE_MAX_BYTES, parseDataUrl } from "./evidence-media.js";

export const ASSET_PHOTO_MAX_BYTES = EVIDENCE_MAX_BYTES;

function parseAssetPhoto(data) {
  const parsed = parseDataUrl(data);
  if (parsed.error) return parsed;
  if (!fileIsSafe(parsed.bytes, parsed.mime)) return { error: "Upload a JPEG, PNG or WebP photo." };
  return parsed;
}
export const ASSET_PHOTO_LIMIT = 5;

const MANAGER = new Set(["building_manager", "oc_manager", "property_manager"]);

async function managedBuilding(db, user, id) {
  if (!MANAGER.has(user.role)) return null;
  return await db.prepare(`SELECT buildings.* FROM buildings
    JOIN building_assignments ON building_assignments.building_id = buildings.id
    WHERE buildings.id = ? AND buildings.organisation_id = ? AND building_assignments.user_id = ? AND buildings.archived = 0`).get(id, user.organisation_id, user.id);
}

export function buildingAssetCode(name, existing) {
  if (existing) return String(existing).slice(0, 12).toUpperCase();
  const parts = String(name || "Building").toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "B";
  if (parts.length === 1) return parts[0].slice(0, 6);
  return (parts[0].slice(0, 3) + parts[1].slice(0, 3)).slice(0, 6);
}

function publicAsset(row, locationName = "") {
  return {
    id: row.id,
    buildingId: row.building_id,
    assetNumber: row.asset_number,
    name: row.name,
    locationId: row.location_id || "",
    locationName,
    make: row.make || "",
    model: row.model || "",
    serialNumber: row.serial_number || "",
    installOn: row.install_on || "",
    warrantyExpiresOn: row.warranty_expires_on || "",
    condition: row.condition || "",
    notes: row.notes || "",
    archived: !!row.archived_at,
    archivedAt: row.archived_at || "",
    createdAt: row.created_at
  };
}

async function nextAssetNumber(db, building, custom) {
  const trimmed = String(custom || "").trim();
  if (trimmed) {
    const taken = await db.prepare("SELECT id FROM building_assets WHERE building_id = ? AND asset_number = ? AND archived_at = ''").get(building.id, trimmed);
    if (taken) throw new Error("DUPLICATE_NUMBER");
    return trimmed;
  }
  let code = building.asset_code || "";
  if (!code) {
    code = buildingAssetCode(building.name, "");
    await db.prepare("UPDATE buildings SET asset_code = ? WHERE id = ?").run(code, building.id);
    building.asset_code = code;
  }
  const rows = await db.prepare("SELECT asset_number FROM building_assets WHERE building_id = ? ORDER BY asset_number DESC").all(building.id);
  let max = 0;
  for (const row of rows) {
    const tail = String(row.asset_number || "").split("-").pop();
    const n = Number(tail);
    if (Number.isInteger(n) && n > max) max = n;
  }
  return code + "-" + String(max + 1).padStart(4, "0");
}

export async function resolveAssetForJob(db, config, user, building, body) {
  const settings = await moneySettings(db, config);
  if (!canUseAssetRegister(user, settings)) return { assetId: "", created: null };
  const assetId = String(body?.assetId || "").trim();
  const assetName = String(body?.assetName || "").trim();
  if (assetId) {
    const row = await db.prepare("SELECT * FROM building_assets WHERE id = ? AND building_id = ? AND organisation_id = ? AND archived_at = ''").get(assetId, building.id, user.organisation_id);
    if (!row) throw new Error("ASSET_NOT_FOUND");
    return { assetId: row.id, created: null };
  }
  if (!assetName) return { assetId: "", created: null };
  const now = new Date().toISOString();
  return await withTransaction(db, async () => {
    const existing = await db.prepare("SELECT * FROM building_assets WHERE building_id = ? AND lower(name) = lower(?) AND archived_at = ''").get(building.id, assetName);
    if (existing) return { assetId: existing.id, created: null };
    const id = newId();
    const number = await nextAssetNumber(db, building, "");
    await db.prepare(`INSERT INTO building_assets (id, building_id, organisation_id, asset_number, name, location_id, make, model, serial_number,
      install_on, warranty_expires_on, condition, notes, archived_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, '', '', '', '', '', '', '', '', ?)`).run(
      id, building.id, user.organisation_id, number, assetName, String(body?.locationId || "").trim(), now
    );
    await audit(db, { actorId: user.id, organisationId: user.organisation_id, action: "asset.created", subjectType: "asset", subjectId: id, detail: { buildingId: building.id, fromJob: true } });
    return { assetId: id, created: publicAsset(await db.prepare("SELECT * FROM building_assets WHERE id = ?").get(id)) };
  });
}

export function registerAssetRoutes(app, { db, config, sendError, requireUser, requireJson }) {
  app.get("/api/buildings/:id/assets", requireUser, async (req, res) => {
    const building = await managedBuilding(db, req.user, req.params.id);
    if (!building) return sendError(res, 404, "That building is not on your account.");
    const settings = await moneySettings(db, config);
    if (!canUseAssetRegister(req.user, settings)) return sendError(res, 403, "Assets are for building managers unless the owner switches them on for property managers.");
    const rows = await db.prepare(`SELECT building_assets.*, building_locations.name AS location_name FROM building_assets
      LEFT JOIN building_locations ON building_locations.id = building_assets.location_id
      WHERE building_assets.building_id = ? AND building_assets.organisation_id = ?
      ORDER BY building_assets.archived_at, building_assets.name`).all(building.id, req.user.organisation_id);
    res.json({ assets: rows.map(row => publicAsset(row, row.location_name || "")) });
  });

  app.post("/api/buildings/:id/assets", requireJson, requireUser, async (req, res) => {
    const building = await managedBuilding(db, req.user, req.params.id);
    if (!building) return sendError(res, 404, "That building is not on your account.");
    const settings = await moneySettings(db, config);
    if (!canUseAssetRegister(req.user, settings)) return sendError(res, 403, "Assets are for building managers unless the owner switches them on for property managers.");
    const name = String(req.body?.name || "").trim();
    if (name.length < 2) return sendError(res, 400, "Add a name for the asset.");
    try {
      const asset = await withTransaction(db, async () => {
        const id = newId();
        const now = new Date().toISOString();
        const number = await nextAssetNumber(db, building, req.body?.assetNumber);
        const locationId = String(req.body?.locationId || "").trim();
        if (locationId) {
          const loc = await db.prepare("SELECT id FROM building_locations WHERE id = ? AND building_id = ?").get(locationId, building.id);
          if (!loc) throw new Error("BAD_LOCATION");
        }
        await db.prepare(`INSERT INTO building_assets (id, building_id, organisation_id, asset_number, name, location_id, make, model, serial_number,
          install_on, warranty_expires_on, condition, notes, archived_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?)`).run(
          id, building.id, req.user.organisation_id, number, name, locationId,
          String(req.body?.make || "").slice(0, 80), String(req.body?.model || "").slice(0, 80), String(req.body?.serialNumber || "").slice(0, 80),
          String(req.body?.installOn || "").slice(0, 10), String(req.body?.warrantyExpiresOn || "").slice(0, 10),
          String(req.body?.condition || "").slice(0, 40), String(req.body?.notes || "").slice(0, 2000), now
        );
        await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "asset.created", subjectType: "asset", subjectId: id, detail: { buildingId: building.id } });
        return publicAsset(await db.prepare("SELECT * FROM building_assets WHERE id = ?").get(id));
      });
      res.status(201).json({ asset });
    } catch (err) {
      if (err.message === "DUPLICATE_NUMBER") return sendError(res, 400, "That asset number is already on this building.");
      if (err.message === "BAD_LOCATION") return sendError(res, 400, "That location is not on this building.");
      throw err;
    }
  });

  app.get("/api/assets/:id", requireUser, async (req, res) => {
    const settings = await moneySettings(db, config);
    if (req.user.role === "property_manager" && !canUseAssetRegister(req.user, settings)) {
      return sendError(res, 403, "Assets are for building managers unless the owner switches them on for property managers.");
    }
    const row = await visibleAsset(db, req.user, req.params.id, config);
    if (!row) return sendError(res, 404, "That asset is not on your account.");
    const loc = row.location_id ? await db.prepare("SELECT name FROM building_locations WHERE id = ?").get(row.location_id) : null;
    const photos = (await db.prepare("SELECT id, stored_name, content_type, original_name, created_at FROM building_asset_photos WHERE asset_id = ? ORDER BY created_at").all(row.id))
      .map(p => ({ id: p.id, originalName: p.original_name, createdAt: p.created_at }));
    res.json({ asset: publicAsset(row, loc?.name || ""), photos });
  });

  app.patch("/api/assets/:id", requireJson, requireUser, async (req, res) => {
    const settings = await moneySettings(db, config);
    if (!canUseAssetRegister(req.user, settings)) return sendError(res, 403, "Assets are for building managers unless the owner switches them on for property managers.");
    const row = await visibleAsset(db, req.user, req.params.id, config);
    if (!row) return sendError(res, 404, "That asset is not on your account.");
    const updates = {};
    if (req.body?.name != null) updates.name = String(req.body.name).trim();
    if (req.body?.make != null) updates.make = String(req.body.make).slice(0, 80);
    if (req.body?.model != null) updates.model = String(req.body.model).slice(0, 80);
    if (req.body?.serialNumber != null) updates.serial_number = String(req.body.serialNumber).slice(0, 80);
    if (req.body?.installOn != null) updates.install_on = String(req.body.installOn).slice(0, 10);
    if (req.body?.warrantyExpiresOn != null) updates.warranty_expires_on = String(req.body.warrantyExpiresOn).slice(0, 10);
    if (req.body?.condition != null) updates.condition = String(req.body.condition).slice(0, 40);
    if (req.body?.notes != null) updates.notes = String(req.body.notes).slice(0, 2000);
    if (req.body?.locationId != null) updates.location_id = String(req.body.locationId).trim();
    if (updates.name !== undefined && updates.name.length < 2) return sendError(res, 400, "Add a name for the asset.");
    if (req.body?.archived === true) updates.archived_at = row.archived_at || new Date().toISOString();
    if (req.body?.archived === false) updates.archived_at = "";
    const fields = Object.keys(updates);
    if (!fields.length) return res.json({ asset: publicAsset(row) });
    const sql = fields.map(key => `${key} = ?`).join(", ");
    await db.prepare(`UPDATE building_assets SET ${sql} WHERE id = ?`).run(...fields.map(key => updates[key]), row.id);
    res.json({ asset: publicAsset(await db.prepare("SELECT * FROM building_assets WHERE id = ?").get(row.id)) });
  });

  app.get("/api/assets/:id/history", requireUser, async (req, res) => {
    const settings = await moneySettings(db, config);
    if (!canUseAssetRegister(req.user, settings)) return sendError(res, 403, "Assets are for building managers unless the owner switches them on for property managers.");
    const row = await visibleAsset(db, req.user, req.params.id, config);
    if (!row) return sendError(res, 404, "That asset is not on your account.");
    res.json({ history: await assetHistory(db, row, true) });
  });

  app.post("/api/assets/:id/photos", requireJson, requireUser, async (req, res) => {
    const settings = await moneySettings(db, config);
    if (!canUseAssetRegister(req.user, settings)) return sendError(res, 403, "Assets are for building managers unless the owner switches them on for property managers.");
    const row = await visibleAsset(db, req.user, req.params.id, config);
    if (!row) return sendError(res, 404, "That asset is not on your account.");
    const count = (await db.prepare("SELECT COUNT(*) AS n FROM building_asset_photos WHERE asset_id = ?").get(row.id)).n;
    if (count >= ASSET_PHOTO_LIMIT) return sendError(res, 400, "This asset already has five photos.");
    const parsed = parseAssetPhoto(req.body?.data);
    if (parsed.error) return sendError(res, 400, parsed.error);
    if (parsed.bytes.length > ASSET_PHOTO_MAX_BYTES) return sendError(res, 400, "Each equipment photo can be up to 8 MB.");
    const id = newId();
    const ext = parsed.mime === "image/png" ? ".png" : parsed.mime === "image/webp" ? ".webp" : ".jpg";
    const stored = `assets/${row.id}/${id}${ext}`;
    await saveObject(config, "photo", stored, parsed.bytes, parsed.mime);
    await db.prepare(`INSERT INTO building_asset_photos (id, asset_id, stored_name, content_type, original_name, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(id, row.id, stored, parsed.mime, String(req.body?.filename || "photo" + ext).slice(0, 120), new Date().toISOString());
    res.status(201).json({ photo: { id, originalName: String(req.body?.filename || "photo") } });
  });

  app.post("/api/assets/:id/documents", requireJson, requireUser, async (req, res) => {
    const settings = await moneySettings(db, config);
    if (!canUseAssetRegister(req.user, settings)) return sendError(res, 403, "Assets are for building managers unless the owner switches them on for property managers.");
    const row = await visibleAsset(db, req.user, req.params.id, config);
    if (!row) return sendError(res, 404, "That asset is not on your account.");
    const parsed = parseAssetPhoto(req.body?.data);
    if (parsed.error) return sendError(res, 400, parsed.error);
    if (parsed.bytes.length > ASSET_PHOTO_MAX_BYTES) return sendError(res, 400, "Each document can be up to 8 MB.");
    const id = newId();
    const stored = `assets/${row.id}/doc-${id}.bin`;
    await saveObject(config, "document", stored, parsed.bytes, parsed.mime || "application/octet-stream");
    await db.prepare(`INSERT INTO building_asset_documents (id, asset_id, stored_name, content_type, original_name, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(id, row.id, stored, parsed.mime || "application/octet-stream", String(req.body?.filename || "document").slice(0, 120), new Date().toISOString());
    res.status(201).json({ document: { id, originalName: String(req.body?.filename || "document") } });
  });

  app.get("/api/assets/:id/photos/:photoId", requireUser, async (req, res) => {
    const row = await visibleAsset(db, req.user, req.params.id, config);
    if (!row) return sendError(res, 404, "That asset is not on your account.");
    const photo = await db.prepare("SELECT * FROM building_asset_photos WHERE id = ? AND asset_id = ?").get(req.params.photoId, row.id);
    if (!photo) return sendError(res, 404, "That photo is not on this asset.");
    const bytes = await readObject(config, "photo", photo.stored_name);
    if (!bytes) return sendError(res, 404, "That photo file is not stored.");
    res.setHeader("Content-Type", photo.content_type || "image/jpeg");
    res.send(bytes);
  });
}

export async function listEquipmentPhotos(db, assetId) {
  return (await db.prepare("SELECT id, original_name, created_at FROM building_asset_photos WHERE asset_id = ? ORDER BY created_at").all(assetId))
    .map(p => ({ id: p.id, originalName: p.original_name, createdAt: p.created_at }));
}

export async function equipmentPhotosForJob(db, user, config, job) {
  if (!job.asset_id) return [];
  if (user.role === "contractor") {
    if (String(job.contractor_user_id || "") !== String(user.id)) return [];
    return listEquipmentPhotos(db, job.asset_id);
  }
  if (user.role === "property_manager") {
    const settings = await moneySettings(db, config);
    if (!canUseAssetRegister(user, settings)) return [];
  }
  return listEquipmentPhotos(db, job.asset_id);
}

async function visibleAsset(db, user, id, config) {
  const settings = await moneySettings(db, config);
  if (user.role === "contractor") return null;
  if (!MANAGER.has(user.role)) return null;
  if (user.role === "property_manager" && !canUseAssetRegister(user, settings)) return null;
  return await db.prepare(`SELECT building_assets.* FROM building_assets
    JOIN building_assignments ON building_assignments.building_id = building_assets.building_id
    WHERE building_assets.id = ? AND building_assets.organisation_id = ? AND building_assignments.user_id = ?`).get(id, user.organisation_id, user.id);
}

export async function assetHistory(db, assetRow, showContractor) {
  const jobs = await db.prepare(`SELECT jobs.*, budget_codes.name AS budget_code_name, users.name AS contractor_name FROM jobs
    LEFT JOIN budget_codes ON budget_codes.id = jobs.budget_code_id
    LEFT JOIN users ON users.id = jobs.contractor_user_id
    WHERE jobs.asset_id = ? ORDER BY jobs.created_at DESC`).all(assetRow.id);
  const out = [];
  for (const job of jobs) {
    const ledger = await summarizeJobLedger(db, job);
    const before = await db.prepare("SELECT id FROM job_evidence WHERE job_id = ? AND stage = 'before' AND kind = 'photo' ORDER BY created_at DESC LIMIT 1").get(job.id);
    const after = await db.prepare("SELECT id FROM job_evidence WHERE job_id = ? AND stage = 'after' AND kind = 'photo' ORDER BY created_at DESC LIMIT 1").get(job.id);
    out.push({
      jobId: job.id,
      title: job.title,
      status: job.stage,
      closedAt: job.closed_at || "",
      approvedCents: ledger.approved,
      paidCents: ledger.paid,
      budgetCode: job.budget_code_name || "",
      contractorName: showContractor ? (job.contractor_name || "") : "",
      beforePhotoId: before?.id || "",
      afterPhotoId: after?.id || ""
    });
  }
  return out;
}

export async function assetForClient(db, user, config, job) {
  if (!job.asset_id) return null;
  if (user.role === "contractor") {
    const booked = String(job.contractor_user_id || "") === String(user.id);
    const quoted = booked || !!(await db.prepare("SELECT 1 AS ok FROM quotes WHERE job_id = ? AND contractor_user_id = ? AND status NOT IN ('withdrawn', 'declined')").get(job.id, user.id));
    if (!quoted) return null;
    const row = await db.prepare("SELECT id, name, asset_number FROM building_assets WHERE id = ?").get(job.asset_id);
    return row ? { id: row.id, name: row.name, number: row.asset_number } : null;
  }
  const settings = await moneySettings(db, config);
  if (!canUseAssetRegister(user, settings)) return null;
  const row = await db.prepare("SELECT * FROM building_assets WHERE id = ?").get(job.asset_id);
  if (!row) return null;
  return publicAsset(row);
}