/** Trades that do not require a trade licence document (insurance still required). */
export const TRADES_WITHOUT_LICENCE = new Set(["handyman", "cleaning", "garden", "hard-rubbish", "other"]);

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