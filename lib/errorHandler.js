/**
 * Final Express error handler.
 *
 * Upload validation errors are the client's fault and must not look like a
 * server crash:
 *   - multer "file too large"            → 413
 *   - other multer errors (field, count) → 400
 *   - errors carrying an explicit 4xx status (e.g. a fileFilter rejecting the
 *     file type sets err.status = 400)  → that status, with its message
 * Everything else stays a 500 whose message is only shown in development.
 */
const multer = require("multer");

function errorHandler(err, req, res, _next) {
  if (err instanceof multer.MulterError) {
    const tooLarge = err.code === "LIMIT_FILE_SIZE";
    return res.status(tooLarge ? 413 : 400).json({
      success: false,
      code: tooLarge ? "FILE_TOO_LARGE" : "INVALID_UPLOAD",
      error: tooLarge ? "The file is too large." : "Invalid upload.",
    });
  }
  const status = Number(err && (err.status || err.statusCode));
  if (status >= 400 && status < 500) {
    return res.status(status).json({ success: false, error: String(err.message || "Bad request") });
  }
  console.error("[Server Error]", err && err.stack);
  return res.status(500).json({
    success: false,
    error: "Internal server error",
    message: process.env.NODE_ENV === "development" ? err && err.message : undefined,
  });
}

module.exports = { errorHandler };
