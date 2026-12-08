/**
 * GET /images/<category>/<product_id>/<file> — PUBLIC product images.
 *
 * Seller uploads are stored by visual-ml-service on ITS Railway Volume. That
 * service is private (no public domain), so the API streams them from the
 * service's /images route over the private network. Image URLs stored in
 * MongoDB stay exactly as before ("/images/…").
 *
 * Images that are NOT on the volume (e.g. the original catalogue images shipped
 * with the frontend in public/images) are answered with a redirect to the
 * frontend's static copy: IMAGE_FALLBACK_ORIGIN, or FRONTEND_ORIGIN when unset.
 * The frontend is pointed here per Vercel project (its VITE_ML_URL), so no
 * shared vercel.json rewrite is needed and other deployments of this repository
 * are unaffected.
 *
 * Only image files are served: safe path segments, image extensions, an image
 * content type from upstream. Responses never reveal the internal address.
 */
const axios = require("axios");

const EXT_RE = /\.(jpe?g|png|webp|gif)$/i;
const SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/;
const IMAGE_TYPE_RE = /^image\/(jpeg|png|webp|gif)$/i;

/** Validated path segments for an /images request, or null. (Pure; exported for tests.) */
function safeImagePath(rel) {
  if (typeof rel !== "string" || !rel || rel.length > 512) return null;
  const parts = rel.split("/");
  if (parts.length < 2 || parts.length > 6) return null;
  if (parts.some((p) => !SEGMENT_RE.test(p) || p === "." || p === ".." || p.startsWith("."))) return null;
  if (!EXT_RE.test(parts[parts.length - 1])) return null;
  return parts;
}

/** Validated http(s) origin for the static fallback, or "" (pure; exported for tests). */
function fallbackOrigin(env = process.env) {
  const raw = String(env.IMAGE_FALLBACK_ORIGIN || env.FRONTEND_ORIGIN || "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) return "";
    return u.origin; // scheme + host + port only: the path always comes from the validated request
  } catch {
    return "";
  }
}

const notFound = (res) => res.status(404).json({ success: false, error: "Not found" });

function redirectOrMiss(res, parts, missStatus = 404) {
  const origin = fallbackOrigin();
  if (origin) {
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.redirect(302, `${origin}/images/${parts.map(encodeURIComponent).join("/")}`);
  }
  return missStatus === 503
    ? res.status(503).json({ success: false, error: "Image temporarily unavailable" })
    : notFound(res);
}

async function productImageHandler(req, res) {
  const parts = safeImagePath(req.params[0]);
  if (!parts) return notFound(res);
  const base = String(process.env.VISUAL_ML_URL || "").trim().replace(/\/$/, "");
  if (!base) return redirectOrMiss(res, parts); // ML service not deployed → only static images exist
  let upstream;
  try {
    upstream = await axios.get(`${base}/images/${parts.map(encodeURIComponent).join("/")}`, {
      responseType: "stream",
      timeout: 15000,
      maxRedirects: 0,
      validateStatus: () => true,
    });
  } catch {
    return redirectOrMiss(res, parts, 503); // ML service unreachable: static images still work
  }
  const type = String(upstream.headers["content-type"] || "").split(";")[0].trim();
  if (upstream.status !== 200 || !IMAGE_TYPE_RE.test(type)) {
    upstream.data.resume();
    return redirectOrMiss(res, parts);
  }
  res.setHeader("Content-Type", type);
  if (upstream.headers["content-length"]) res.setHeader("Content-Length", upstream.headers["content-length"]);
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.setHeader("X-Content-Type-Options", "nosniff");
  upstream.data.on("error", () => res.destroy());
  return upstream.data.pipe(res);
}

module.exports = { productImageHandler, safeImagePath, fallbackOrigin };
