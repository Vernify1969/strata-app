/** Trades that do not require a trade licence document (insurance still required). */
export const TRADES_WITHOUT_LICENCE = new Set(["handyman", "cleaning", "garden", "hard-rubbish", "other"]);

/** Platform trade ids (keep in sync with the job-posting trade list in the web app). */
export const TRADE_CATALOG = [
  { id: "plumbing", name: "Plumbing" },
  { id: "electrical", name: "Electrical" },
  { id: "handyman", name: "Handyman" },
  { id: "hard-rubbish", name: "Hard rubbish" },
  { id: "cleaning", name: "Cleaning" },
  { id: "aircon", name: "Air conditioning" },
  { id: "painting", name: "Painting" },
  { id: "doors", name: "Doors, gates and locks" },
  { id: "pest", name: "Pest control" },
  { id: "fire", name: "Fire safety" },
  { id: "garden", name: "Gardening and landscaping" },
  { id: "roof", name: "Roofing and gutters" },
  { id: "other", name: "Other service" }
];

const TRADE_IDS = new Set(TRADE_CATALOG.map(row => row.id));

export function parseTradeLicenceRules(settings) {
  const raw = settings?.tradeLicenceRules;
  if (!raw || typeof raw !== "object") return {};
  return raw;
}

export function tradeRequiresLicence(tradeId, settings = {}) {
  const rules = parseTradeLicenceRules(settings);
  if (Object.prototype.hasOwnProperty.call(rules, tradeId)) return !!rules[tradeId];
  return !TRADES_WITHOUT_LICENCE.has(tradeId);
}

export function contractorNeedsLicence(trades, settings = {}) {
  const list = Array.isArray(trades) ? trades : [];
  return list.some(tradeId => tradeRequiresLicence(tradeId, settings));
}

export function sanitizeTradeLicenceRules(raw) {
  if (!raw || typeof raw !== "object") return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!TRADE_IDS.has(key)) continue;
    out[key] = !!value;
  }
  return out;
}

export function tradeLicenceSettingsList(settings = {}) {
  return TRADE_CATALOG.map(trade => ({
    id: trade.id,
    name: trade.name,
    requiresLicence: tradeRequiresLicence(trade.id, settings)
  }));
}