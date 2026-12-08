/**
 * File storage for the API service — local filesystem only (Railway Volume in
 * production), no third-party storage.
 *
 * Storage root (first match wins):
 *   1. UPLOAD_ROOT                          explicit path, e.g. /data/uploads
 *   2. $RAILWAY_VOLUME_MOUNT_PATH/uploads   set by Railway when a volume is attached
 *   3. <project>/uploads                    local development
 * Files written to (1) or (2) survive restarts and redeploys; (3) inside a
 * container does NOT. With STORAGE_REQUIRE_PERSISTENT=true, uploads fail (503)
 * instead of being written to non-persistent storage.
 *
 * Layout under the root (unchanged from before):
 *   Public  : Banners/ Categories/ CategoryPlaceholders/ Reviews/   → /uploads/<dir>/…
 *   Private : BNPL/<buyer>/<app>/  Dispute/<id>/  Order/<id>/        → signed /api/files/private only
 *
 * Reads fall back to <project>/uploads (files bundled with the code), so anything
 * shipped in the repository keeps working when the root moves to a volume.
 * Stored references stay RELATIVE ("Banners/x.png"), never absolute paths.
 */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const multer = require("multer");

const BUNDLED_BASE = path.join(__dirname, "..", "uploads");

class StorageError extends Error {
  constructor(message, { status = 500, code = "STORAGE_ERROR" } = {}) {
    super(message);
    this.name = "StorageError";
    this.status = status;
    this.code = code;
  }
}

/** Resolve the storage root from the environment (pure; exported for tests). */
function resolveStorageRoot(env = process.env) {
  const explicit = String(env.UPLOAD_ROOT || "").trim();
  if (explicit) return { root: path.resolve(explicit), source: "UPLOAD_ROOT", persistent: true };
  const volume = String(env.RAILWAY_VOLUME_MOUNT_PATH || "").trim();
  if (volume) return { root: path.resolve(volume, "uploads"), source: "RAILWAY_VOLUME_MOUNT_PATH", persistent: true };
  return { root: path.resolve(BUNDLED_BASE), source: "project", persistent: false };
}

const STORAGE = resolveStorageRoot();
const UPLOAD_BASE = STORAGE.root;
const BNPL_ROOT = path.join(UPLOAD_BASE, "BNPL");
const ORDER_ROOT = path.join(UPLOAD_BASE, "Order");
const DISPUTE_ROOT = path.join(UPLOAD_BASE, "Dispute");
const REVIEW_VOICE_ROOT = path.join(UPLOAD_BASE, "Reviews");
const CATEGORY_ROOT = path.join(UPLOAD_BASE, "Categories");
const CATEGORY_PLACEHOLDER_ROOT = path.join(UPLOAD_BASE, "CategoryPlaceholders");

/** Read locations, in order: the storage root, then files bundled with the code. */
const READ_BASES = [...new Set([UPLOAD_BASE, path.resolve(BUNDLED_BASE)])];

function requiresPersistent(env = process.env) {
  return String(env.STORAGE_REQUIRE_PERSISTENT || "").trim().toLowerCase() === "true";
}

/** Startup report (paths and status only). */
function storageInfo(env = process.env) {
  const info = { root: UPLOAD_BASE, source: STORAGE.source, persistent: STORAGE.persistent, writable: false };
  try {
    fs.mkdirSync(UPLOAD_BASE, { recursive: true });
    const probe = path.join(UPLOAD_BASE, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, "ok");
    fs.unlinkSync(probe);
    info.writable = true;
  } catch (e) {
    info.error = e.code || "unwritable";
  }
  info.uploadsAllowed = info.writable && (STORAGE.persistent || !requiresPersistent(env));
  return info;
}

function _assertWritable() {
  if (requiresPersistent() && !STORAGE.persistent) {
    throw new StorageError("File storage is not configured.", { status: 503, code: "STORAGE_NOT_CONFIGURED" });
  }
}

function _ensure(p) {
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
}

function ensureBnplDir(buyerId, applicationId) {
  const dir = path.join(BNPL_ROOT, String(buyerId), String(applicationId));
  _ensure(dir);
  return dir;
}

function ensureOrderDir(orderId) {
  const dir = path.join(ORDER_ROOT, String(orderId));
  _ensure(dir);
  return dir;
}

function ensureDisputeDir(disputeId) {
  const dir = path.join(DISPUTE_ROOT, String(disputeId));
  _ensure(dir);
  return dir;
}

function ensureReviewVoiceDir() {
  _ensure(REVIEW_VOICE_ROOT);
  return REVIEW_VOICE_ROOT;
}

// Private uploads (BNPL / Dispute / Order) get a 128-bit random suffix so their
// file names cannot be guessed. They are served only through signed
// /api/files/private links (lib/privateFiles.js), never via /uploads.
const _privateSuffix = () => crypto.randomBytes(16).toString("hex");

function _localRel(...parts) {
  return parts.join("/").replace(/\\/g, "/");
}

const _safeName = (s) => String(s).replace(/[^a-zA-Z0-9._-]/g, "_");

/** Write a file under <root>/<folder>/<filename>; returns the RELATIVE reference stored in MongoDB. */
async function _write(folder, filename, buffer) {
  _assertWritable();
  const absDir = path.join(UPLOAD_BASE, ...folder.split("/"));
  _ensure(absDir);
  const name = _safeName(filename);
  // Write to a temp name then rename: a crash mid-write never leaves a half file.
  const tmp = path.join(absDir, `.${name}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, buffer);
  fs.renameSync(tmp, path.join(absDir, name));
  return _localRel(folder, name);
}

function _withSuffix(filename) {
  const p = path.parse(_safeName(filename));
  return `${p.name}_${_privateSuffix()}${p.ext}`;
}

function saveBnplUpload(buyerId, applicationId, filename, buffer) {
  _assertWritable();
  const dir = ensureBnplDir(buyerId, applicationId);
  fs.writeFileSync(path.join(dir, filename), buffer);
  return _localRel("BNPL", String(buyerId), String(applicationId), filename);
}

async function saveBnplUploadAsync(buyerId, applicationId, filename, buffer) {
  return _write(_localRel("BNPL", _safeName(buyerId), _safeName(applicationId)), _withSuffix(filename), buffer);
}

function saveDisputeUpload(disputeId, filename, buffer) {
  _assertWritable();
  const dir = ensureDisputeDir(disputeId);
  fs.writeFileSync(path.join(dir, filename), buffer);
  return _localRel("Dispute", String(disputeId), filename);
}

async function saveDisputeUploadAsync(disputeId, filename, buffer) {
  return _write(_localRel("Dispute", _safeName(disputeId)), _withSuffix(filename), buffer);
}

function saveOrderUpload(orderId, filename, buffer) {
  _assertWritable();
  const dir = ensureOrderDir(orderId);
  fs.writeFileSync(path.join(dir, filename), buffer);
  return _localRel("Order", String(orderId), filename);
}

async function saveOrderUploadAsync(orderId, filename, buffer) {
  return _write(_localRel("Order", _safeName(orderId)), _withSuffix(filename), buffer);
}

function saveReviewVoice(buyerId, productId, buffer, ext = "mp3") {
  _assertWritable();
  const safeBuyer = String(buyerId).replace(/[^a-zA-Z0-9_-]/g, "_");
  const safeProduct = String(productId).replace(/[^a-zA-Z0-9_-]/g, "_");
  const filename = `${safeBuyer}_${safeProduct}.${ext}`;
  ensureReviewVoiceDir();
  fs.writeFileSync(path.join(REVIEW_VOICE_ROOT, filename), buffer);
  return _localRel("Reviews", filename);
}

async function saveReviewVoiceAsync(buyerId, productId, buffer, ext = "mp3", agent = "") {
  const safeBuyer = String(buyerId).replace(/[^a-zA-Z0-9_-]/g, "_");
  const safeProduct = String(productId).replace(/[^a-zA-Z0-9_-]/g, "_");
  const safeAgent = String(agent || "voice").replace(/[^a-zA-Z0-9_-]/g, "_");
  const safeExt = String(ext).replace(/[^a-zA-Z0-9]/g, "") || "mp3";
  const stamp = Date.now().toString(36);
  return _write("Reviews", `${safeBuyer}_${safeProduct}_${safeAgent}_${stamp}.${safeExt}`, buffer);
}

function reviewVoicePath(buyerId, productId, ext = "mp3") {
  const safeBuyer = String(buyerId).replace(/[^a-zA-Z0-9_-]/g, "_");
  const safeProduct = String(productId).replace(/[^a-zA-Z0-9_-]/g, "_");
  return _localRel("Reviews", `${safeBuyer}_${safeProduct}.${ext}`);
}

/** Split a stored relative reference into safe path parts (null if unsafe). */
function _safeParts(rel) {
  if (typeof rel !== "string" || !rel || rel.length > 1024) return null;
  if (/^[a-z]+:/i.test(rel) || rel.startsWith("/") || rel.startsWith("\\")) return null;
  const parts = rel.split(/[\\/]+/);
  if (parts.some((p) => p === "" || p === "." || p === "..")) return null;
  return parts;
}

/**
 * Absolute path of a stored RELATIVE reference: the storage root first, then
 * files bundled with the code. Returns the storage-root path when the file
 * exists nowhere (callers check existence). http(s) refs are returned as-is.
 */
function resolvePath(relativePath) {
  if (!relativePath) return relativePath;
  if (/^https?:\/\//i.test(relativePath)) return relativePath;
  const parts = _safeParts(String(relativePath).replace(/\\/g, "/"));
  if (!parts) return path.join(UPLOAD_BASE, "__invalid__");
  for (const base of READ_BASES) {
    const abs = path.resolve(base, ...parts);
    if (abs.startsWith(base + path.sep) && fs.existsSync(abs)) return abs;
  }
  return path.resolve(UPLOAD_BASE, ...parts);
}

/** Local filesystem path for OCR / readers. Only stored local references are accepted. */
async function materializeLocal(fileRef) {
  if (!fileRef) throw new Error("No file path");
  if (/^https?:\/\//i.test(fileRef)) throw new Error("Remote file references are not supported");
  const abs = resolvePath(fileRef);
  if (!fs.existsSync(abs)) throw new Error("File not found");
  return abs;
}

/** URL for PUBLIC uploads only (banners, category icons, review voices). Private files: lib/privateFiles.js */
function publicUrl(relativePath) {
  if (!relativePath) return "";
  if (/^https?:\/\//i.test(relativePath)) return relativePath;
  return "/uploads/" + String(relativePath).split(path.sep).join("/");
}

// Public upload folders a stored reference may be deleted from (never private ones).
const PUBLIC_DELETE_DIRS = ["banners", "categories", "categoryplaceholders", "reviews"];

/**
 * Delete a PUBLIC upload given the reference stored in MongoDB (relative path,
 * optionally prefixed with /uploads/). Only files inside the STORAGE ROOT are
 * removed — never private folders, never files bundled with the code, never
 * anything outside the root. Never throws; returns true if a file was removed.
 */
async function deletePublicUpload(ref) {
  if (!ref || typeof ref !== "string" || /^https?:\/\//i.test(ref)) return false;
  const parts = _safeParts(ref.replace(/^\/?uploads\//i, ""));
  if (!parts || !PUBLIC_DELETE_DIRS.includes(parts[0].toLowerCase())) return false;
  const abs = path.resolve(UPLOAD_BASE, ...parts);
  if (!abs.startsWith(UPLOAD_BASE + path.sep)) return false;
  try {
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) { fs.unlinkSync(abs); return true; }
  } catch { /* ignore */ }
  return false;
}

const bnplMemoryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = ["image/jpeg", "image/png", "image/webp", "application/pdf"].includes(file.mimetype);
    cb(ok ? null : Object.assign(new Error("Unsupported file type: " + file.mimetype), { status: 400 }), ok);
  },
});

const disputeMemoryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = [
      "image/jpeg", "image/png", "image/webp", "image/jpg",
      "application/pdf",
      "video/mp4",
      "application/zip", "application/x-zip-compressed",
    ].includes(file.mimetype);
    cb(ok ? null : Object.assign(new Error("Unsupported file type: " + file.mimetype), { status: 400 }), ok);
  },
});

function makeBnplUploadMiddleware() {
  return bnplMemoryUpload.fields([
    { name: "cnic_front", maxCount: 1 },
    { name: "cnic_back", maxCount: 1 },
    { name: "utility_bill", maxCount: 1 },
  ]);
}

/** Single-file upload for CNIC OCR preview (before full BNPL submit). */
function makeBnplOcrPreviewMiddleware() {
  return bnplMemoryUpload.single("cnic_front");
}

function makeDisputeUploadMiddleware() {
  return disputeMemoryUpload.array("evidence", 5);
}

function ensureCategoryDir() {
  _ensure(CATEGORY_ROOT);
  return CATEGORY_ROOT;
}

function ensureCategoryPlaceholderDir() {
  _ensure(CATEGORY_PLACEHOLDER_ROOT);
  return CATEGORY_PLACEHOLDER_ROOT;
}

function saveCategoryIcon(filename, buffer) {
  _assertWritable();
  ensureCategoryDir();
  fs.writeFileSync(path.join(CATEGORY_ROOT, filename), buffer);
  return _localRel("Categories", filename);
}

async function saveCategoryIconAsync(filename, buffer) {
  return _write("Categories", filename, buffer);
}

/** Dowry Estimation / admin category placeholder images. */
async function saveCategoryPlaceholderAsync(filename, buffer) {
  return _write("CategoryPlaceholders", filename, buffer);
}

async function saveBannerUploadAsync(filename, buffer) {
  return _write("Banners", filename, buffer);
}

const categoryIconMemoryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = ["image/jpeg", "image/png", "image/webp", "image/svg+xml"].includes(file.mimetype);
    cb(ok ? null : Object.assign(new Error("Unsupported file type: " + file.mimetype), { status: 400 }), ok);
  },
});

function makeCategoryIconUploadMiddleware() {
  return categoryIconMemoryUpload.single("icon");
}

function makeCategoryPlaceholderUploadMiddleware() {
  return categoryIconMemoryUpload.single("placeholder");
}

module.exports = {
  UPLOAD_BASE,
  BUNDLED_BASE,
  READ_BASES,
  BNPL_ROOT,
  ORDER_ROOT,
  DISPUTE_ROOT,
  REVIEW_VOICE_ROOT,
  CATEGORY_ROOT,
  CATEGORY_PLACEHOLDER_ROOT,
  StorageError,
  resolveStorageRoot,
  requiresPersistent,
  storageInfo,
  ensureBnplDir,
  ensureOrderDir,
  ensureDisputeDir,
  ensureReviewVoiceDir,
  ensureCategoryDir,
  ensureCategoryPlaceholderDir,
  saveBnplUpload,
  saveBnplUploadAsync,
  saveDisputeUpload,
  saveDisputeUploadAsync,
  saveOrderUpload,
  saveOrderUploadAsync,
  saveReviewVoice,
  saveReviewVoiceAsync,
  saveCategoryIcon,
  saveCategoryIconAsync,
  saveCategoryPlaceholderAsync,
  saveBannerUploadAsync,
  deletePublicUpload,
  reviewVoicePath,
  resolvePath,
  materializeLocal,
  publicUrl,
  makeBnplUploadMiddleware,
  makeBnplOcrPreviewMiddleware,
  makeDisputeUploadMiddleware,
  makeCategoryIconUploadMiddleware,
  makeCategoryPlaceholderUploadMiddleware,
};
