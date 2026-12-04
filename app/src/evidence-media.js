import { fileIsSafe } from "./documents.js";

export const EVIDENCE_MAX_BYTES = 8 * 1024 * 1024;
export const JOB_PHOTO_LIMIT = 10;

const PHOTO_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);

export function parseDataUrl(data) {
  if (typeof data !== "string" || !data.startsWith("data:")) return { error: "Upload the photo or video file." };
  const match = /^data:([^;]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(data.trim());
  if (!match) return { error: "That file could not be read." };
  const bytes = Buffer.from(match[2].replace(/\s/g, ""), "base64");
  if (!bytes.length) return { error: "That file is empty." };
  if (bytes.length > EVIDENCE_MAX_BYTES) return { error: "That file is too large." };
  return { mime: match[1], bytes };
}

export function evidenceBytesOk(bytes, kind, mime) {
  if (kind === "photo") {
    if (!PHOTO_MIMES.has(mime)) return false;
    return fileIsSafe(bytes, mime);
  }
  if (kind === "video") {
    if (mime !== "video/mp4" && mime !== "video/quicktime") return false;
    return bytes.length > 12 && bytes.slice(4, 8).toString() === "ftyp";
  }
  return false;
}

export function evidenceExtension(kind, mime) {
  if (kind === "video") return ".mp4";
  if (mime === "image/png") return ".png";
  if (mime === "image/webp") return ".webp";
  return ".jpg";
}

export function evidenceStorageName(jobId, id, ext) {
  return `jobs/${jobId}/${id}${ext}`;
}