import { CBD, centreOf, haversineKm } from "./area.js";
import { complianceBlock, contractorVerification } from "./documents.js";

export const LAUNCH_RADIUS_KM = 12;
export const FIND_DISTANCE_KM = 12;

function melbourneToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function jobCoords(building) {
  if (building.lat != null && building.lng != null) {
    return { lat: Number(building.lat), lng: Number(building.lng) };
  }
  const centre = centreOf(building.postcode || "");
  return centre ? { lat: centre.lat, lng: centre.lng } : null;
}

function kmFromCbd(lat, lng) {
  return haversineKm(lat, lng, CBD.lat, CBD.lng);
}

function parseTrades(user) {
  try {
    const parsed = JSON.parse(user?.trades || "[]");
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export function requiredInsuranceMillions(job, building) {
  let payload = {};
  try { payload = JSON.parse(job.payload || "{}"); } catch { payload = {}; }
  const requested = Number(payload.insurance);
  if (Number.isFinite(requested) && requested > 0) return requested;
  const buildingMin = Number(building?.min_insurance_millions);
  if (Number.isFinite(buildingMin) && buildingMin > 0) return buildingMin;
  return 20;
}

export async function listContractorQuoteRequestJobIds(db, user, config = {}, options = {}) {
  const today = options.today || melbourneToday();
  const launchKm = Number(options.launchKm) > 0 ? Number(options.launchKm) : LAUNCH_RADIUS_KM;
  const findKm = Number(options.findKm) > 0 ? Number(options.findKm) : FIND_DISTANCE_KM;
  const trades = parseTrades(user);
  const tradeFilter = options.tradeFilter === "all" || options.tradeFilter == null ? "all" : String(options.tradeFilter);

  const rows = await db.prepare(`SELECT jobs.*, buildings.lat, buildings.lng, buildings.postcode, buildings.min_insurance_millions
    FROM jobs
    JOIN buildings ON buildings.id = jobs.building_id
    WHERE jobs.stage = 'open'`).all();

  const status = await contractorVerification(db, user.id, config, today);
  const coverOnFile = Number(status.coverMillions || 0);
  const ids = [];

  for (const row of rows) {
    if (row.quote_deadline && row.quote_deadline < today) continue;

    if (tradeFilter !== "all" && row.trade_id !== tradeFilter) continue;
    if (row.trade_id !== "other" && trades.length && !trades.includes(row.trade_id)) continue;

    const place = jobCoords(row);
    if (!place) continue;
    const km = kmFromCbd(place.lat, place.lng);
    if (km > launchKm + 0.001 || km > findKm + 0.001) continue;

    const quoted = await db.prepare(`SELECT 1 AS ok FROM quotes
      WHERE job_id = ? AND contractor_user_id = ? AND status != 'withdrawn'`).get(row.id, user.id);
    if (quoted) continue;

    const blocked = await complianceBlock(db, user.id, today, config, {
      buildingId: row.building_id,
      jobTradeId: row.trade_id
    });
    if (blocked) continue;

    if (!status.verified) continue;

    const insuranceNeed = requiredInsuranceMillions(row, row);
    if (coverOnFile + 0.0001 < insuranceNeed) continue;

    ids.push(row.id);
  }

  return ids;
}

export async function countContractorQuoteRequests(db, user, config = {}, options = {}) {
  return (await listContractorQuoteRequestJobIds(db, user, config, options)).length;
}