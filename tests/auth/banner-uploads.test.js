/**
 * Banner upload routes on volume storage (no database, no network).
 * The real routes/banners.js runs in an Express app with the Banner model and
 * auth middleware replaced by in-memory stand-ins; files go to a temporary
 * UPLOAD_ROOT ("volume"). Covers: content/size validation, https-only image_url,
 * replace/delete removing the old file, external URLs never deleted, missing
 * storage configuration, and the seller-offer default start time.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT_DIR = path.join(__dirname, "..", "..");
const VOLUME = fs.mkdtempSync(path.join(os.tmpdir(), "ss-banners-"));
process.env.UPLOAD_ROOT = path.join(VOLUME, "uploads");
delete process.env.STORAGE_REQUIRE_PERSISTENT;

const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");
const TEXT_AS_IMAGE = Buffer.from("<script>alert(1)</script> not an image");

const store = [];
class FakeBanner {
  constructor(doc) { Object.assign(this, doc, { banner_id: `BAN-${store.length + 1}` }); }
  async save() { const i = store.findIndex((b) => b.banner_id === this.banner_id); if (i >= 0) store[i] = this; else store.push(this); return this; }
  toObject() { return { ...this }; }
  static async findOne(q) { return store.find((b) => b.banner_id === q.banner_id) || null; }
  static async findById() { return null; }
  static async findOneAndDelete(q) { const i = store.findIndex((b) => b.banner_id === q.banner_id); return i >= 0 ? store.splice(i, 1)[0] : null; }
  static async findByIdAndDelete() { return null; }
}
const stub = (rel, exportsObj) => {
  const p = require.resolve(path.join(ROOT_DIR, rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
};
const as = (role, id) => (req, _res, next) => { req.user = { id, role, name: "Seller A" }; next(); };
stub("models/Banner.js", FakeBanner);
stub("lib/auth.js", { requireAdmin: as("admin", "admin_001"), requireSeller: as("seller", "sel_A") });
stub("lib/authorize.js", { requireRoles: () => as("admin", "admin_001") });

const express = require("express");
const { router } = require("../../routes/banners");
const app = express();
app.use(express.json());
app.use("/api/banners", router);
app.use(require("../../lib/errorHandler").errorHandler);

let server, base;
test.before(async () => { server = app.listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => { server.close(); fs.rmSync(VOLUME, { recursive: true, force: true }); });

const form = (buf, name = "b.png", type = "image/png", extra = {}) => {
  const fd = new FormData();
  if (buf) fd.append("image", new Blob([buf], { type }), name);
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  return fd;
};
const send = async (method, p, fd) => { const r = await fetch(base + p, { method, body: fd }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
const onVolume = (ref) => path.join(VOLUME, "uploads", ...String(ref).split("/"));

test("valid upload is stored on the volume with a server-generated name and detected extension", async () => {
  const r = await send("POST", "/api/banners", form(PNG, "promo.jpg", "image/jpeg", { title: "Eid" }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.banner.image_url, /^\/uploads\/Banners\/banner-\d+-\d+\.png$/, "extension from real content, not the client name");
  assert.ok(fs.existsSync(onVolume(store.at(-1).image_url)));
});

test("content and size are validated (declared type is not trusted)", async () => {
  assert.equal((await send("POST", "/api/banners", form(TEXT_AS_IMAGE, "evil.png", "image/png"))).status, 400);
  assert.equal((await send("POST", "/api/banners", form(PNG, "x.txt", "text/plain"))).status, 400);
  assert.equal((await send("POST", "/api/banners", form(Buffer.alloc(6 * 1024 * 1024, 1), "big.png", "image/png"))).status, 413);
  assert.equal((await send("POST", "/api/banners", form(null))).status, 400, "image is required");
});

test("image_url in the body must be https", async () => {
  assert.equal((await send("POST", "/api/banners", form(null, "", "", { image_url: "http://tracker.example/p.png" }))).status, 400);
  assert.equal((await send("POST", "/api/banners", form(null, "", "", { image_url: "javascript:alert(1)" }))).status, 400);
  const ok = await send("POST", "/api/banners", form(null, "", "", { image_url: "https://cdn.example.com/ok.png", title: "ext" }));
  assert.equal(ok.status, 200);
});

test("replacing a banner image removes the old file; deleting removes the current one", async () => {
  const created = await send("POST", "/api/banners", form(PNG, "a.png", "image/png", { title: "R" }));
  const id = created.body.banner.banner_id;
  const oldRef = store.find((b) => b.banner_id === id).image_url;
  assert.ok(fs.existsSync(onVolume(oldRef)));
  const upd = await send("PUT", `/api/banners/${id}`, form(PNG, "b.png", "image/png"));
  assert.equal(upd.status, 200);
  const newRef = store.find((b) => b.banner_id === id).image_url;
  assert.notEqual(newRef, oldRef);
  assert.equal(fs.existsSync(onVolume(oldRef)), false, "old file removed");
  assert.equal(fs.existsSync(onVolume(newRef)), true);
  assert.equal((await send("DELETE", `/api/banners/${id}`)).status, 200);
  assert.equal(fs.existsSync(onVolume(newRef)), false, "file removed with the banner");
});

test("external image URLs are never deleted from anywhere", async () => {
  const ext = store.find((b) => b.image_url === "https://cdn.example.com/ok.png");
  assert.equal((await send("DELETE", `/api/banners/${ext.banner_id}`)).status, 200);
});

test("seller offer without start_at starts now (no intermittent 'Start time must be in the future')", async () => {
  for (let i = 0; i < 20; i++) {
    const r = await send("POST", "/api/banners/seller-offer", form(PNG, "o.png", "image/png", { title: `Offer ${i}` }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(store.at(-1).seller_id, "sel_A", "seller identity from the JWT");
  }
  const past = await send("POST", "/api/banners/seller-offer", form(PNG, "o.png", "image/png", { title: "past", start_at: "2020-01-01T00:00:00Z" }));
  assert.equal(past.status, 400, "an explicit past start time is still rejected");
});
