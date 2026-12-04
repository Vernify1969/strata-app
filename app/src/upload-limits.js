/** Maximum decoded file size for licence, invoice, evidence and report uploads. */
export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

/** JSON body limit for base64-wrapped uploads (roughly 4/3 expansion plus header). */
export const MAX_UPLOAD_JSON_BYTES = Math.ceil(MAX_UPLOAD_BYTES * 4 / 3) + 64 * 1024;

export function dataUrlByteLength(data) {
  if (typeof data !== "string" || !data.startsWith("data:")) return 0;
  const comma = data.indexOf(",");
  if (comma < 0) return 0;
  const b64 = data.slice(comma + 1);
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}