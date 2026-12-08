/**
 * Validate uploaded images by their CONTENT, not the browser-declared MIME type
 * (which the client controls). Used before anything is stored.
 */

const SIGNATURES = {
  "image/jpeg": (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/png": (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/gif": (b) => b.length > 6 && ["GIF87a", "GIF89a"].includes(b.subarray(0, 6).toString("latin1")),
  "image/webp": (b) => b.length > 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP",
};
const EXT = { "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp" };

/** Real image type from the file's first bytes, or null. */
function sniffImageType(buffer) {
  if (!Buffer.isBuffer(buffer)) return null;
  for (const [mime, test] of Object.entries(SIGNATURES)) if (test(buffer)) return mime;
  return null;
}

function _badRequest(message, status = 400) {
  return Object.assign(new Error(message), { status, code: status === 413 ? "FILE_TOO_LARGE" : "INVALID_IMAGE" });
}

/**
 * Throws an error with .status 400 (not an allowed image) or 413 (too large).
 * Returns { mime, ext } for the detected type.
 */
function assertImageBuffer(buffer, { allowed = Object.keys(SIGNATURES), maxBytes = 5 * 1024 * 1024 } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw _badRequest("The uploaded file is empty.");
  if (buffer.length > maxBytes) throw _badRequest("The file is too large.", 413);
  const mime = sniffImageType(buffer);
  if (!mime || !allowed.includes(mime)) {
    const list = allowed.map((m) => m.replace("image/", "").toUpperCase()).join(", ");
    throw _badRequest(`The file is not a valid image. Allowed: ${list}.`);
  }
  return { mime, ext: EXT[mime] };
}

/** True for an https URL without credentials (used for externally hosted banner images). */
function isSafeHttpsUrl(value, maxLength = 2048) {
  if (typeof value !== "string" || !value || value.length > maxLength) return false;
  try {
    const u = new URL(value);
    return u.protocol === "https:" && !u.username && !u.password && Boolean(u.hostname);
  } catch {
    return false;
  }
}

module.exports = { sniffImageType, assertImageBuffer, isSafeHttpsUrl, EXT };
