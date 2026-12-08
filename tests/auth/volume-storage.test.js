/**
 * API file storage on a Railway-Volume-style root (no third-party storage).
 *
 * Uses a temporary directory as the "volume" (UPLOAD_ROOT) and the REAL server.js
 * app for retrieval. Restart and configuration scenarios run in separate child
 * processes (the storage root is fixed at start-up, like a real service).
 * Covers: root resolution, uploads, public/private retrieval, deletion,
 * restart safety, bundled read-only fallback, missing storage configuration,
 * and the public /images proxy for seller product images.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawnSync } = require("node:child_process");

const ROOT_DIR = path.join(__dirname, "..", "..");
const VOLUME = fs.mkdtempSync(path.join(os.tmpdir(), "ss-volume-"));
process.env.UPLOAD_ROOT = path.join(VOLUME, "uploads");
process.env.JWT_ACCESS_SECRET ||= "x".repeat(64);
process.env.FRONTEND_ORIGIN ||= "http://localhost:3000";
process.env.INTERNAL_API_SECRET ||= "test-internal";
delete process.env.STORAGE_REQUIRE_PERSISTENT;
delete process.env.RAILWAY_VOLUME_MOUNT_PATH;

const storage = require("../../lib/storage");
const { signPrivateFileUrl } = require("../../lib/privateFiles");
const { app } = require("../../server");

const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");

let server, base;
test.before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); fs.rmSync(VOLUME, { recursive: true, force: true }); });

/** Run a snippet in a NEW Node process (= a service restart) with the given env. */
function inNewProcess(code, env) {
  const r = spawnSync(process.execPath, ["-e", code], {
    cwd: ROOT_DIR, encoding: "utf8", timeout: 30000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, ...env },
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split("\n").pop());
}

// ── root resolution ─────────────────────────────────────────────────────────
test("storage root: UPLOAD_ROOT > RAILWAY_VOLUME_MOUNT_PATH/uploads > project folder", () => {
  const r1 = storage.resolveStorageRoot({ UPLOAD_ROOT: "/data/uploads", RAILWAY_VOLUME_MOUNT_PATH: "/vol" });
  assert.deepEqual([r1.root, r1.source, r1.persistent], [path.resolve("/data/uploads"), "UPLOAD_ROOT", true]);
  const r2 = storage.resolveStorageRoot({ RAILWAY_VOLUME_MOUNT_PATH: "/vol" });
  assert.deepEqual([r2.root, r2.source, r2.persistent], [path.resolve("/vol/uploads"), "RAILWAY_VOLUME_MOUNT_PATH", true]);
  const r3 = storage.resolveStorageRoot({});
  assert.deepEqual([r3.root, r3.source, r3.persistent], [path.resolve(ROOT_DIR, "uploads"), "project", false]);
  assert.equal(storage.UPLOAD_BASE, path.resolve(VOLUME, "uploads"), "this process uses the test volume");
  const info = storage.storageInfo();
  assert.equal(info.writable, true);
  assert.equal(info.uploadsAllowed, true);
});

// ── uploads + retrieval ─────────────────────────────────────────────────────
test("public uploads are written to the volume, stored as relative refs, and served at /uploads/<dir>", async () => {
  const ref = await storage.saveBannerUploadAsync("banner-1-2.png", PNG);
  assert.equal(ref, "Banners/banner-1-2.png", "relative reference, never an absolute path");
  assert.ok(fs.existsSync(path.join(VOLUME, "uploads", "Banners", "banner-1-2.png")));
  assert.deepEqual(fs.readdirSync(path.join(VOLUME, "uploads", "Banners")).filter((f) => f.endsWith(".tmp")), [], "no temp files left");
  const r = await fetch(base + storage.publicUrl(ref));
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), PNG);

  const cat = await storage.saveCategoryIconAsync("icon-furniture.png", PNG);
  assert.equal((await fetch(base + storage.publicUrl(cat))).status, 200);
  const voice = await storage.saveReviewVoiceAsync("BUY-1", "sp_1", Buffer.from("ID3fake-mp3"), "mp3", "warm");
  assert.match(voice, /^Reviews\/BUY-1_sp_1_warm_[a-z0-9]+\.mp3$/);
  assert.equal((await fetch(base + storage.publicUrl(voice))).status, 200);
});

test("private uploads: unguessable names, never public, served only via signed links", async () => {
  const bnpl = await storage.saveBnplUploadAsync("BUY-1", "BNPL-1", "cnic_front.png", PNG);
  const disp = await storage.saveDisputeUploadAsync("DSP-1", "photo 1.png", PNG);
  const ord = await storage.saveOrderUploadAsync("ORD-1", "invoice.pdf", Buffer.from("%PDF-1.4 fake"));
  assert.match(bnpl, /^BNPL\/BUY-1\/BNPL-1\/cnic_front_[0-9a-f]{32}\.png$/);
  assert.match(disp, /^Dispute\/DSP-1\/photo_1_[0-9a-f]{32}\.png$/);
  assert.match(ord, /^Order\/ORD-1\/invoice_[0-9a-f]{32}\.pdf$/);
  for (const ref of [bnpl, disp, ord]) {
    assert.ok(fs.existsSync(path.join(VOLUME, "uploads", ...ref.split("/"))), ref);
    assert.equal((await fetch(`${base}/uploads/${ref}`)).status, 404, `not public: ${ref}`);
  }
  for (const evil of ["/uploads/Banners/../BNPL/x.png", "/uploads/Banners/%2e%2e/BNPL/x.png", "/uploads/Banners/.env"]) {
    assert.ok([403, 404].includes((await fetch(base + evil)).status), evil);
  }
  const link = signPrivateFileUrl(bnpl);
  const ok = await fetch(base + link);
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("cache-control"), /no-store/);
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), PNG);
  const tampered = link.replace(/sig=([^&]{4})/, "sig=AAAA");
  assert.equal((await fetch(base + tampered)).status, 404);
});

test("bundled files (shipped with the code) stay readable but are never deleted", async () => {
  const bundled = fs.readdirSync(path.join(ROOT_DIR, "uploads", "Banners")).find((f) => /\.(png|jpe?g|webp)$/i.test(f));
  assert.ok(bundled, "repository has at least one bundled banner");
  const r = await fetch(`${base}/uploads/Banners/${encodeURIComponent(bundled)}`);
  assert.equal(r.status, 200, "served from the bundled fallback when not on the volume");
  assert.equal(await storage.deletePublicUpload(`Banners/${bundled}`), false);
  assert.ok(fs.existsSync(path.join(ROOT_DIR, "uploads", "Banners", bundled)), "bundled file untouched");
});

// ── deletion ────────────────────────────────────────────────────────────────
test("deletePublicUpload removes volume files only; never private, traversal or external refs", async () => {
  const ref = await storage.saveBannerUploadAsync("to-delete.png", PNG);
  assert.equal(await storage.deletePublicUpload(`/uploads/${ref}`), true);
  assert.equal((await fetch(base + storage.publicUrl(ref))).status, 404, "gone after delete");
  const priv = await storage.saveDisputeUploadAsync("DSP-2", "keep.png", PNG);
  for (const bad of [priv, "BNPL/x/y.png", "Banners/../../package.json", "../server.js", "https://cdn.example.com/a.png", "", null]) {
    assert.equal(await storage.deletePublicUpload(bad), false, String(bad));
  }
  assert.ok(fs.existsSync(path.join(VOLUME, "uploads", ...priv.split("/"))), "private file untouched");
  assert.ok(fs.existsSync(path.join(ROOT_DIR, "package.json")));
});

// ── restart safety ──────────────────────────────────────────────────────────
test("restart-safe: a file written by one process is found by the next (same volume)", () => {
  const vol = fs.mkdtempSync(path.join(os.tmpdir(), "ss-restart-"));
  try {
    const env = { RAILWAY_VOLUME_MOUNT_PATH: vol };
    const first = inNewProcess(`
      const s = require("./lib/storage");
      s.saveBnplUploadAsync("BUY-9", "APP-9", "bill.png", Buffer.from("png-bytes")).then((ref) =>
        console.log(JSON.stringify({ ref, root: s.UPLOAD_BASE })));`, env);
    assert.match(first.ref, /^BNPL\/BUY-9\/APP-9\/bill_[0-9a-f]{32}\.png$/);
    assert.ok(!path.isAbsolute(first.ref), "stored reference is relative");
    const second = inNewProcess(`
      const s = require("./lib/storage"); const fs = require("fs");
      const abs = s.resolvePath(${JSON.stringify(first.ref)});
      console.log(JSON.stringify({ root: s.UPLOAD_BASE, exists: fs.existsSync(abs), bytes: fs.readFileSync(abs, "utf8") }));`, env);
    assert.equal(second.root, first.root);
    assert.deepEqual([second.exists, second.bytes], [true, "png-bytes"]);
  } finally {
    fs.rmSync(vol, { recursive: true, force: true });
  }
});

// ── missing storage configuration ──────────────────────────────────────────
test("STORAGE_REQUIRE_PERSISTENT=true without a volume → uploads refused (503), nothing written", () => {
  const r = inNewProcess(`
    const s = require("./lib/storage");
    s.saveBannerUploadAsync("x.png", Buffer.from("x")).then(
      () => console.log(JSON.stringify({ ok: true })),
      (e) => console.log(JSON.stringify({ ok: false, status: e.status, code: e.code, message: e.message, info: s.storageInfo() })));`,
  { STORAGE_REQUIRE_PERSISTENT: "true" });
  assert.deepEqual([r.ok, r.status, r.code], [false, 503, "STORAGE_NOT_CONFIGURED"]);
  assert.equal(r.message, "File storage is not configured.");
  assert.equal(r.info.persistent, false);
  assert.equal(r.info.uploadsAllowed, false);
  const vol = fs.mkdtempSync(path.join(os.tmpdir(), "ss-ok-"));
  try {
    const ok = inNewProcess(`
      const s = require("./lib/storage");
      s.saveBannerUploadAsync("y.png", Buffer.from("y")).then((ref) => console.log(JSON.stringify({ ok: true, ref, info: s.storageInfo() })));`,
    { STORAGE_REQUIRE_PERSISTENT: "true", RAILWAY_VOLUME_MOUNT_PATH: vol });
    assert.deepEqual([ok.ok, ok.ref, ok.info.persistent, ok.info.source], [true, "Banners/y.png", true, "RAILWAY_VOLUME_MOUNT_PATH"]);
  } finally {
    fs.rmSync(vol, { recursive: true, force: true });
  }
});

test("local development (no variables): unchanged project uploads/ folder", () => {
  const r = inNewProcess(`const s = require("./lib/storage"); console.log(JSON.stringify(s.storageInfo()));`, {});
  assert.equal(r.root, path.resolve(ROOT_DIR, "uploads"));
  assert.deepEqual([r.source, r.persistent, r.uploadsAllowed], ["project", false, true]);
});

// ── public product images (/images: visual-ml volume, else static fallback) ──
async function withUpstream(fn) {
  const upstream = http.createServer((req, res) => {
    if (req.url === "/images/furniture/sp_1/a.png") { res.writeHead(200, { "Content-Type": "image/png" }); return res.end(PNG); }
    if (req.url === "/images/furniture/sp_1/page.png") { res.writeHead(200, { "Content-Type": "text/html" }); return res.end("<script>x</script>"); }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const saved = { v: process.env.VISUAL_ML_URL, f: process.env.IMAGE_FALLBACK_ORIGIN };
  process.env.VISUAL_ML_URL = `http://127.0.0.1:${upstream.address().port}`;
  try { await fn(); } finally {
    upstream.close();
    for (const [k, v] of [["VISUAL_ML_URL", saved.v], ["IMAGE_FALLBACK_ORIGIN", saved.f]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const get = (p) => fetch(base + p, { redirect: "manual" });

test("/images/*: seller uploads stream from visual-ml-service; only real images; no fallback configured → 404/503", async () => {
  await withUpstream(async () => {
    process.env.IMAGE_FALLBACK_ORIGIN = "not a url"; // invalid → fallback disabled (FRONTEND_ORIGIN not used)
    const ok = await get("/images/furniture/sp_1/a.png");
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("content-type"), "image/png");
    assert.match(ok.headers.get("cache-control"), /public/);
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), PNG);
    assert.equal((await get("/images/furniture/sp_1/page.png")).status, 404, "non-image content refused");
    assert.equal((await get("/images/furniture/sp_1/missing.png")).status, 404);
    for (const bad of ["/images/furniture/sp_1/x.txt", "/images/../server.js", "/images/a/%2e%2e/b.png", "/images/onlyone.png", "/images/a/.env.png"]) {
      assert.equal((await get(bad)).status, 404, bad);
    }
    process.env.VISUAL_ML_URL = "http://127.0.0.1:1"; // nothing listens
    const down = await get("/images/furniture/sp_1/a.png");
    assert.equal(down.status, 503);
    assert.ok(!(await down.text()).includes("127.0.0.1"), "internal address not revealed");
  });
});

test("/images/*: images not on the volume redirect to the frontend's static copy (no vercel.json rewrite)", async () => {
  await withUpstream(async () => {
    process.env.IMAGE_FALLBACK_ORIGIN = "https://shop.example.com/some/path?x=1";
    const orig = await get("/images/wedding_dress/bridal/sp_474/e00c.jpg"); // original catalogue image
    assert.equal(orig.status, 302);
    assert.equal(orig.headers.get("location"), "https://shop.example.com/images/wedding_dress/bridal/sp_474/e00c.jpg", "origin only; path from the validated request");
    assert.equal((await get("/images/furniture/sp_1/a.png")).status, 200, "volume files are still streamed, not redirected");
    assert.equal((await get("/images/../server.js")).status, 404, "invalid paths never redirect");
    process.env.VISUAL_ML_URL = "http://127.0.0.1:1";
    assert.equal((await get("/images/wedding_dress/bridal/sp_474/e00c.jpg")).status, 302, "ML service down: originals still work");
    delete process.env.VISUAL_ML_URL;
    assert.equal((await get("/images/wedding_dress/bridal/sp_474/e00c.jpg")).status, 302, "ML service not deployed: originals still work");
  });
  const { fallbackOrigin } = require("../../lib/productImages");
  assert.equal(fallbackOrigin({ FRONTEND_ORIGIN: "https://drab.example.app/" }), "https://drab.example.app", "defaults to FRONTEND_ORIGIN");
  assert.equal(fallbackOrigin({ IMAGE_FALLBACK_ORIGIN: "https://a.example", FRONTEND_ORIGIN: "https://b.example" }), "https://a.example");
  for (const bad of ["javascript:alert(1)", "ftp://x.example", "https://user:pw@x.example", "//x.example", "not a url"]) {
    assert.equal(fallbackOrigin({ IMAGE_FALLBACK_ORIGIN: bad }), "", bad);
  }
});

test("vercel.json is unchanged (no rewrite that would affect other Vercel projects of this repository)", () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "vercel.json"), "utf8"));
  assert.deepEqual(cfg.rewrites, [{ source: "/(.*)", destination: "/index.html" }]);
  assert.ok(!JSON.stringify(cfg).includes("railway.app"), "no backend host in shared config");
});
