const ASSET_MANAGERS = new Set(["building_manager", "oc_manager"]);

export function propertyAssetsEnabled(settings) {
  return !!(settings && settings.assetsEnabledProperty);
}

export function canUseAssetRegister(user, settings) {
  if (!user) return false;
  if (ASSET_MANAGERS.has(user.role)) return true;
  if (user.role === "property_manager") return propertyAssetsEnabled(settings);
  return false;
}

export function contractorAssetOnly(user) {
  return user?.role === "contractor";
}