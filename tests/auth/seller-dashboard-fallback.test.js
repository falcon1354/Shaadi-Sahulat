/**
 * Seller dashboard without visual-ml-service (VISUAL_ML_URL unset): the REAL routes/seller.js
 * (scopeProductList, requireProductOwner, sanitizeSellerProductUpdate) served from MongoDB through
 * services/sellerClient.js → lib/sellerCatalog.js. Signed tokens, in-memory collections, no network.
 * Run: npm run test:auth
 */
process.env.JWT_ACCESS_SECRET = "test-access-secret-0123456789-abcdefghijklmnop";
process.env.INTERNAL_API_SECRET = "test-internal-secret-value-xyz";
process.env.FRONTEND_ORIGIN = "http://localhost:3000";
process.env.JWT_ACCESS_TTL = "15m";
process.env.EMAIL_TRANSPORT = "disabled";
process.env.AUTH_LEGACY_HEADERS = "false";
delete process.env.VISUAL_ML_URL;
delete process.env.NODE_ENV;

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const mongoose = require("mongoose");
const tokens = require("../../lib/tokens");
const Admin = require("../../models/Admin");

// ── In-memory collections (operators used by sellerCatalog, productCatalog and lib/auth) ──
const store = { sellers: [], seller_products: [] };
const queries = [];
const clone = (x) => (x == null ? x : structuredClone(x));
function matches(doc, q) {
  return Object.entries(q).every(([k, v]) => {
    if (v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v)) throw new Error(`operator reached a filter: ${k}=${JSON.stringify(v)}`);
    return doc[k] === v;
  });
}
const project = (d, p = {}) => { if (!d) return d; const o = clone(d); for (const [k, v] of Object.entries(p)) if (v === 0) delete o[k]; return o; };
function col(name) {
  const rows = () => store[name];
  return {
    findOne: async (q, o = {}) => { queries.push(q); return project(rows().find((d) => matches(d, q)) || null, o.projection); },
    countDocuments: async (q) => { queries.push(q); return rows().filter((d) => matches(d, q)).length; },
    find(q, o = {}) {
      queries.push(q);
      let r = rows().filter((d) => matches(d, q)).map((d) => project(d, o.projection));
      const cur = {
        sort(spec) { const [[f, dir]] = Object.entries(spec); r.sort((a, b) => (a[f] > b[f] ? dir : a[f] < b[f] ? -dir : 0)); return cur; },
        skip(n) { r = r.slice(n); return cur; }, limit(n) { r = r.slice(0, n); return cur; }, toArray: async () => r,
      };
      return cur;
    },
    updateOne: async (q, u) => { const d = rows().find((x) => matches(x, q)); if (d) Object.assign(d, clone(u.$set)); return { matchedCount: d ? 1 : 0 }; },
    findOneAndDelete: async (q, o = {}) => {
      assert.equal(o.includeResultMetadata, true, "delete asks for result metadata");
      const i = rows().findIndex((x) => matches(x, q));
      const value = i >= 0 ? rows().splice(i, 1)[0] : null;
      return { value, ok: 1 };
    },
  };
}
mongoose.connection.collection = (name) => col(name);
Object.defineProperty(mongoose.connection, "db", { configurable: true, get: () => ({ collection: (name) => col(name) }) });
Admin.findOne = () => ({ select() { return this; }, lean: async () => ({ admin_id: "admin_1", name: "Admin", auth: { token_version: 0 } }) });

const day = (n) => new Date(Date.UTC(2026, 10, n));
function seed() {
  store.sellers = [
    { _id: "s1", seller_id: "sel_A", name: "Bridal House", email: "shop-a@x.test", password_hash: "$2b$10$" + "a".repeat(53), auth: { token_version: 0 }, seller_type: "company" },
    { _id: "s2", seller_id: "sel_B", name: "Electro Mart", email: "shop-b@x.test", password_hash: "$2b$10$" + "b".repeat(53), auth: { token_version: 0 }, seller_type: "company" },
  ];
  const P = (product_id, seller_id, extra) => ({ _id: `o_${product_id}`, product_id, seller_id, title: product_id, category: "bridal_lehenga", price: 1000,
    stock_quantity: 3, availability_status: "available", image_embeddings: [0.1, 0.2], tfidf_vector: [1], created_at: day(1), updated_at: day(1), images: [], ...extra });
  store.seller_products = [
    P("pA1", "sel_A", { created_at: day(3), title: "Red Lehenga" }),
    P("pA2", "sel_A", { created_at: day(2), category: "bridal_sharara" }),
    P("pA3", "sel_A", { created_at: day(1), availability_status: "frozen", stock_quantity: 2 }),
    P("pB1", "sel_B", { category: "led_tv", title: "Samsung TV" }),
  ];
}

const app = express();
app.use(express.json());
app.use("/api/seller", require("../../routes/seller"));
const server = app.listen(0);
const base = () => `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());
test.beforeEach(() => { seed(); queries.length = 0; });

const tok = (kind, sub) => tokens.signAccessToken({ sub, kind, tv: 0, sid: "sid-test" });
const A = () => tok("seller", "sel_A"), B = () => tok("seller", "sel_B"), ADMIN = () => tok("admin", "admin_1");
async function call(method, path, token, body) {
  const headers = { "Content-Type": "application/json", Origin: "http://localhost:3000", "X-Requested-With": "ShaadiSahulat" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(base() + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
const row = (id) => store.seller_products.find((p) => p.product_id === id);

// ── listing ──────────────────────────────────────────────────────────
test("fallback is used only when VISUAL_ML_URL is unset", () => {
  const sc = require("../../lib/sellerCatalog");
  assert.equal(sc.useLocalSellerCatalog({}), true);
  assert.equal(sc.useLocalSellerCatalog({ VISUAL_ML_URL: "  " }), true);
  assert.equal(sc.useLocalSellerCatalog({ VISUAL_ML_URL: "http://visual-ml:5002" }), false);
});

test("seller dashboard list: only the seller's own products, newest first, hidden fields stripped, Flask shape", async () => {
  const r = await call("GET", "/api/seller/products", A());
  assert.equal(r.status, 200);
  assert.equal(r.body.success, true);
  assert.deepEqual(r.body.products.map((p) => p.product_id), ["pA1", "pA2", "pA3"]);
  assert.equal(r.body.total, 3);
  assert.deepEqual([r.body.page, r.body.limit], [1, 20]);
  for (const p of r.body.products) {
    assert.equal(p.seller_id, "sel_A");
    for (const f of ["_id", "image_embeddings", "tfidf_vector"]) assert.ok(!(f in p), f);
    assert.equal(typeof p.created_at, "string", "dates serialised as ISO strings like Flask");
  }
  const own = await call("GET", "/api/seller/products?seller_id=sel_A", A());
  assert.equal(own.body.total, 3);
});

test("isolation: a seller cannot list another seller's products; unauthenticated is refused", async () => {
  assert.equal((await call("GET", "/api/seller/products?seller_id=sel_B", A())).status, 403);
  assert.equal((await call("GET", "/api/seller/products")).status, 401);
  const b = await call("GET", "/api/seller/products", B());
  assert.deepEqual(b.body.products.map((p) => p.product_id), ["pB1"]);
});

test("admin may list any seller; filters (category, status) and pagination match Flask", async () => {
  const r = await call("GET", "/api/seller/products?seller_id=sel_B", ADMIN());
  assert.deepEqual(r.body.products.map((p) => p.product_id), ["pB1"]);
  const page2 = await call("GET", "/api/seller/products?limit=1&page=2", A());
  assert.deepEqual([page2.body.products.map((p) => p.product_id), page2.body.total, page2.body.page, page2.body.limit], [["pA2"], 3, 2, 1]);
  const cat = await call("GET", "/api/seller/products?category=bridal_sharara", A());
  assert.deepEqual(cat.body.products.map((p) => p.product_id), ["pA2"]);
  const frozen = await call("GET", "/api/seller/products?status=frozen", A());
  assert.deepEqual(frozen.body.products.map((p) => p.product_id), ["pA3"]);
});

test("query values can never become Mongo operators", async () => {
  const sc = require("../../lib/sellerCatalog");
  await sc.listProducts({ sellerId: { $ne: "x" }, category: ["a", "b"], status: { $gt: "" }, page: "2abc", limit: "9999" });
  assert.deepEqual(queries.at(-1), { category: "a" });
  const r = await call("GET", "/api/seller/products?seller_id[$ne]=x", ADMIN()); // qs turns this into an object
  assert.equal(r.status, 200);
  assert.equal(r.body.limit, 20);
  const big = await sc.listProducts({ limit: "9999" });
  assert.equal(big.limit, 100, "limit capped at 100");
});

// ── profile / by-email ──────────────────────────────────────────────
test("seller profile: public fields only; unknown seller → 404", async () => {
  const r = await call("GET", "/api/seller/profile/sel_A");
  assert.equal(r.status, 200);
  assert.equal(r.body.seller.name, "Bridal House");
  for (const f of ["_id", "password_hash", "auth"]) assert.ok(!(f in r.body.seller), f);
  assert.equal((await call("GET", "/api/seller/profile/sel_nope")).status, 404);
});

test("by-email: admin only, email normalised, no credentials returned", async () => {
  assert.equal((await call("GET", "/api/seller/by-email?email=shop-a@x.test", A())).status, 403);
  const r = await call("GET", "/api/seller/by-email?email=%20SHOP-A@X.test%20", ADMIN());
  assert.equal(r.status, 200);
  assert.equal(r.body.seller.seller_id, "sel_A");
  assert.ok(!("password_hash" in r.body.seller) && !("auth" in r.body.seller));
  assert.equal((await call("GET", "/api/seller/by-email?email=nobody@x.test", ADMIN())).status, 404);
});

// ── product read / edit ────────────────────────────────────────────
test("product read uses MongoDB and hides embeddings", async () => {
  const r = await call("GET", "/api/seller/product/pA1");
  assert.equal(r.status, 200);
  assert.equal(r.body.product.seller_id, "sel_A");
  assert.ok(!("image_embeddings" in r.body.product));
  assert.equal((await call("GET", "/api/seller/product/nope")).status, 404);
});

test("edit own product: allowed fields change; ownership, ids and protected fields never change", async () => {
  const r = await call("PUT", "/api/seller/product/pA1", A(), {
    title: "Maroon Lehenga", price: 2500, seller_id: "sel_B", product_id: "hijack", admin_approval_status: "approved",
    image_embeddings: [9], major_category: "furniture",
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.product.title, "Maroon Lehenga");
  assert.equal(r.body.product.price, 2500);
  assert.ok(!("image_embeddings" in r.body.product));
  const d = row("pA1");
  assert.deepEqual([d.seller_id, d.product_id, d.admin_approval_status, d.major_category, d.image_embeddings], ["sel_A", "pA1", undefined, undefined, [0.1, 0.2]]);
  assert.ok(d.updated_at instanceof Date && d.updated_at > day(1));
});

test("edit or delete another seller's product → 403 and nothing changes", async () => {
  const before = clone(row("pB1"));
  assert.equal((await call("PUT", "/api/seller/product/pB1", A(), { price: 1 })).status, 403);
  assert.equal((await call("DELETE", "/api/seller/product/pB1", A())).status, 403);
  assert.deepEqual(row("pB1"), before);
  assert.equal((await call("PUT", "/api/seller/product/pA1")).status, 401);
});

test("stock rule matches Flask: 0 → out_of_stock, >0 → available", async () => {
  await call("PUT", "/api/seller/product/pA2", A(), { stock_quantity: 0 });
  assert.equal(row("pA2").availability_status, "out_of_stock");
  await call("PUT", "/api/seller/product/pA2", A(), { stock_quantity: 4 });
  assert.equal(row("pA2").availability_status, "available");
  await call("PUT", "/api/seller/product/pA2", A(), { stock_quantity: 4, availability_status: "hidden" });
  assert.equal(row("pA2").availability_status, "hidden", "seller's explicit hide is respected");
});

test("an admin-frozen product stays frozen when the seller edits stock or status", async () => {
  await call("PUT", "/api/seller/product/pA3", A(), { stock_quantity: 9 });
  assert.equal(row("pA3").availability_status, "frozen");
  assert.equal(row("pA3").stock_quantity, 9);
  await call("PUT", "/api/seller/product/pA3", A(), { availability_status: "available" });
  assert.equal(row("pA3").availability_status, "frozen");
  const adm = await call("PUT", "/api/seller/product/pA3", ADMIN(), { availability_status: "available" });
  assert.equal(adm.status, 200);
  assert.equal(row("pA3").availability_status, "available", "an admin can still unfreeze");
});

// ── delete ──────────────────────────────────────────────────────────
test("delete own product: removed, Flask response shape; second delete → 404; others untouched", async () => {
  const r = await call("DELETE", "/api/seller/product/pA2", A());
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { success: true, product_id: "pA2", files_deleted: 0 });
  assert.equal(row("pA2"), undefined);
  assert.equal((await call("DELETE", "/api/seller/product/pA2", A())).status, 404);
  assert.deepEqual(store.seller_products.map((p) => p.product_id).sort(), ["pA1", "pA3", "pB1"]);
  assert.equal((await call("DELETE", "/api/seller/product/pB1", ADMIN())).status, 200, "admin may remove any product");
});

// ── Flask path unchanged when visual-ml IS configured ──────────────────
test("with VISUAL_ML_URL set, the same calls still go to the Flask service", async () => {
  const hits = [];
  const flask = http.createServer((req, res) => { hits.push(`${req.method} ${req.url.split("?")[0]}`); res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ success: true, products: [], total: 0, seller: {}, product: {} })); });
  await new Promise((r) => flask.listen(0, "127.0.0.1", r));
  process.env.VISUAL_ML_URL = `http://127.0.0.1:${flask.address().port}`;
  delete require.cache[require.resolve("../../services/sellerClient")];
  const client = require("../../services/sellerClient");
  try {
    await client.listProducts({ sellerId: "sel_A" });
    await client.getSellerProfile("sel_A");
    await client.getProduct("pA1");
    await client.updateProduct("pA1", { price: 5 });
    await client.deleteProduct("pA1");
    assert.deepEqual(hits, ["GET /seller/products", "GET /seller/profile/sel_A", "GET /seller/product/pA1", "PUT /seller/product/pA1", "DELETE /seller/product/pA1"]);
    assert.equal(row("pA1").price, 1000, "MongoDB not touched when Flask is configured");
  } finally {
    delete process.env.VISUAL_ML_URL;
    delete require.cache[require.resolve("../../services/sellerClient")];
    flask.close();
  }
});
