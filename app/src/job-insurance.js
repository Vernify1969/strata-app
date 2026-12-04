import { minCoverMillions } from "./documents.js";
import { moneySettings } from "./payments.js";

export function jobInsuranceFromParts(platformMillions, job, building) {
  const platform = Math.max(1, Number(platformMillions) || 5);
  let payload = {};
  try { payload = JSON.parse(job?.payload || "{}"); } catch { payload = {}; }
  const requested = Number(payload.insurance);
  const buildingMin = Number(building?.min_insurance_millions);
  let required = platform;
  if (Number.isFinite(buildingMin) && buildingMin > 0) required = Math.max(required, buildingMin);
  if (Number.isFinite(requested) && requested > 0) required = Math.max(required, requested);
  return required;
}

export async function jobInsuranceRequirementMillions(db, config, job, building) {
  const settings = await moneySettings(db, config);
  return jobInsuranceFromParts(minCoverMillions(settings), job, building);
}

export function clampJobInsuranceMillions(platformMillions, building, requestedRaw) {
  const platform = Math.max(1, Number(platformMillions) || 5);
  const buildingMin = Number(building?.min_insurance_millions);
  let requested = Number(requestedRaw);
  if (!Number.isFinite(requested) || requested <= 0) {
    requested = platform;
    if (Number.isFinite(buildingMin) && buildingMin > 0) requested = Math.max(requested, buildingMin);
    return requested;
  }
  let value = Math.max(platform, requested);
  if (Number.isFinite(buildingMin) && buildingMin > 0) value = Math.max(value, buildingMin);
  return value;
}