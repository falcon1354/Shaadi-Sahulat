/**
 * Seller dashboard data served directly from MongoDB when visual-ml-service is NOT deployed
 * (VISUAL_ML_URL unset — the same switch as lib/productCatalog.js and lib/sellerStore.js).
 *
 * Mirrors the Flask endpoints and visual-ml-service/mongo_seller.py exactly:
 *   GET    /seller/profile/<id>   -> get_seller()            (no _id / password_hash / auth)
 *   GET    /seller/by-email       -> get_seller_by_email()   (email trimmed + lowercased)
 *   GET    /seller/products       -> list_products()         (seller_id, `category`, availability status, pagination)
 *   GET    /seller/product/<id>   -> lib/productCatalog.getProduct()
 *   PUT    /seller/product/<id>   -> update_product()        (same allowed fields + restock rule)
 *   DELETE /seller/product/<id>   -> delete_product()
 * One deliberate difference: a product an admin has frozen stays frozen when its stock changes
 * (Flask's restock rule would flip it back to "available").
 *
 * Authorization is NOT done here: routes/seller.js keeps scopeProductList (sellers only see their own
 * products), requireProductOwner and sanitizeSellerProductUpdate in front of every call.
 */
const mongoose = require("mongoose");
const productCatalog = require("./productCatalog");

const SELLERS_COLLECTION = "sellers";
const PRODUCTS_COLLECTION = "seller_products";
const SELLER_PUBLIC_PROJECTION = { _id: 0, password_hash: 0, auth: 0 };
const LIST_PROJECTION = { _id: 0, image_embeddings: 0, tfidf_vector: 0 };
const MAX_LIMIT = 100;

// Same set as mongo_seller.update_product allowed_fields.
const ALLOWED_UPDATE_FIELDS = new Set([
  "title", "description", "color", "fabric", "embroidery_type",
  "size", "material", "brand", "condition", "city",
  "price", "discount_price", "discount_pct", "stock_quantity",
  "availability_status",
  "marketplace_type", "original_price", "is_final_sale",
  "admin_approval_status",
]);

/**
 * MongoDB only when visual-ml-service is NOT configured. Deliberately independent of
 * productCatalog.useLocalCatalog() (which keeps public reads on MongoDB even when Flask is up):
 * seller edits/deletes must go through Flask when it exists, so it can delete image files from
 * its volume and refresh its search cache.
 */
const useLocalSellerCatalog = (env = process.env) => !String(env.VISUAL_ML_URL || "").trim();

function _db() {
  const db = mongoose.connection && mongoose.connection.db;
  if (!db) throw new Error("Database not connected");
  return db;
}

/** Plain string from a query value (arrays/objects never reach a Mongo filter as operators). */
function _str(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === "object" && !Array.isArray(v)) return null;
  const s = String(Array.isArray(v) ? v[0] : v).trim();
  return s || null;
}

function _int(v, def) {
  const n = Number.parseInt(_str(v) ?? "", 10);
  return Number.isFinite(n) ? n : def;
}

function _iso(doc) {
  if (!doc) return doc;
  for (const k of ["created_at", "updated_at"]) if (doc[k] instanceof Date) doc[k] = doc[k].toISOString();
  for (const img of Array.isArray(doc.images) ? doc.images : []) {
    if (img && img.uploaded_at instanceof Date) img.uploaded_at = img.uploaded_at.toISOString();
  }
  return doc;
}

async function getSellerProfile(sellerId) {
  const id = _str(sellerId);
  const seller = id ? await _db().collection(SELLERS_COLLECTION).findOne({ seller_id: id }, { projection: SELLER_PUBLIC_PROJECTION }) : null;
  if (!seller) return { success: false, error: "Seller not found" };
  return { success: true, seller };
}

async function getSellerByEmail(email) {
  const e = _str(email);
  if (!e) return { success: false, error: "email query param required" };
  const seller = await _db().collection(SELLERS_COLLECTION).findOne({ email: e.toLowerCase() }, { projection: SELLER_PUBLIC_PROJECTION });
  if (!seller) return { success: false, error: "Seller not found" };
  return { success: true, seller };
}

/** Same query and response shape as Flask list_seller_products / mongo_seller.list_products. */
async function listProducts({ sellerId, category, status, page, limit } = {}) {
  let p = _int(page, 1); if (p < 1) p = 1;
  let l = _int(limit, 20); if (l < 1) l = 20; if (l > MAX_LIMIT) l = MAX_LIMIT;
  const query = {};
  const sid = _str(sellerId), cat = _str(category), st = _str(status);
  if (sid) query.seller_id = sid;
  if (cat) query.category = cat;
  if (st) query.availability_status = st;
  const col = _db().collection(PRODUCTS_COLLECTION);
  const [total, products] = await Promise.all([
    col.countDocuments(query),
    col.find(query, { projection: LIST_PROJECTION }).sort({ created_at: -1 }).skip((p - 1) * l).limit(l).toArray(),
  ]);
  return { success: true, products: products.map(_iso), total, page: p, limit: l };
}

async function getProduct(productId) {
  const result = await productCatalog.getProduct(productId);
  if (result && result.product) _iso(result.product);
  return result;
}

/** Same allowed fields and restock rule as mongo_seller.update_product (admin freezes are kept). */
async function updateProduct(productId, updates = {}) {
  const id = _str(productId);
  if (!id) return { success: false, error: "Product not found" };
  const col = _db().collection(PRODUCTS_COLLECTION);
  const current = await col.findOne({ product_id: id }, { projection: { _id: 0, availability_status: 1 } });
  if (!current) return { success: false, error: "Product not found" };

  const safe = {};
  for (const [k, v] of Object.entries(updates || {})) if (ALLOWED_UPDATE_FIELDS.has(k)) safe[k] = v;
  safe.updated_at = new Date();
  if ("stock_quantity" in safe) {
    const qty = Number.parseInt(safe.stock_quantity, 10) || 0;
    const forced = String(safe.availability_status || "").toLowerCase();
    if (current.availability_status === "frozen" && !("availability_status" in safe)) {
      // admin freeze stays in place
    } else if (qty > 0 && !["hidden", "freeze", "processing"].includes(forced)) {
      safe.availability_status = "available";
    } else if (qty <= 0 && !["hidden", "freeze"].includes(forced)) {
      safe.availability_status = "out_of_stock";
    }
  }
  await col.updateOne({ product_id: id }, { $set: safe });
  const updated = await col.findOne({ product_id: id }, { projection: { _id: 0, image_embeddings: 0 } });
  if (!updated) return { success: false, error: "Product not found" };
  return { success: true, product: _iso(updated) };
}

/**
 * Same as Flask delete_seller_product. Image files are not removed here: without visual-ml the
 * catalogue images are static frontend files, not files this server owns.
 */
async function deleteProduct(productId) {
  const id = _str(productId);
  // includeResultMetadata: always { value } (driver 5 and 6), never confused with a product field.
  const res = id ? await _db().collection(PRODUCTS_COLLECTION).findOneAndDelete({ product_id: id }, { includeResultMetadata: true }) : null;
  if (!res || !res.value) return { success: false, error: "Product not found" };
  return { success: true, product_id: id, files_deleted: 0 };
}

module.exports = {
  useLocalSellerCatalog, getSellerProfile, getSellerByEmail, listProducts, getProduct, updateProduct, deleteProduct,
  ALLOWED_UPDATE_FIELDS,
};
