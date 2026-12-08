/**
 * lib/errorHandler.js — upload validation errors are 4xx, not 500.
 * Runs a real Express app + multer on an ephemeral local port (no DB, no network).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const multer = require("multer");
const { errorHandler } = require("../../lib/errorHandler");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1024 },
  fileFilter: (req, file, cb) =>
    ["image/jpeg", "image/png"].includes(file.mimetype)
      ? cb(null, true)
      : cb(Object.assign(new Error(`Invalid file type: ${file.mimetype}.`), { status: 400 }), false),
});

const app = express();
app.post("/up", upload.single("image"), (req, res) => res.json({ ok: true, size: req.file?.size }));
app.get("/boom", () => { throw new Error("secret internal detail"); });
app.get("/teapot", () => { throw Object.assign(new Error("No coffee"), { status: 418 }); });
app.use(errorHandler);

let server, base;
test.before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const post = (bytes, type, field = "image") => {
  const fd = new FormData();
  fd.append(field, new Blob([Buffer.alloc(bytes, 1)], { type }), "f.bin");
  return fetch(base + "/up", { method: "POST", body: fd });
};

test("valid small image passes through", async () => {
  const r = await post(100, "image/jpeg");
  assert.equal(r.status, 200);
});

test("file over the size limit → 413 FILE_TOO_LARGE", async () => {
  const r = await post(5000, "image/jpeg");
  assert.equal(r.status, 413);
  assert.equal((await r.json()).code, "FILE_TOO_LARGE");
});

test("wrong file type → 400 with the filter's message", async () => {
  const r = await post(100, "text/plain");
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /Invalid file type: text\/plain/);
});

test("unexpected upload field → 400 INVALID_UPLOAD", async () => {
  const r = await post(100, "image/jpeg", "other");
  assert.equal(r.status, 400);
  assert.equal((await r.json()).code, "INVALID_UPLOAD");
});

test("explicit 4xx status on an error is respected", async () => {
  assert.equal((await fetch(base + "/teapot")).status, 418);
});

test("other errors stay 500 and hide the message outside development", async () => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  const orig = console.error; console.error = () => {};
  try {
    const r = await fetch(base + "/boom");
    assert.equal(r.status, 500);
    const body = await r.json();
    assert.equal(body.error, "Internal server error");
    assert.ok(!JSON.stringify(body).includes("secret internal detail"));
  } finally {
    console.error = orig;
    process.env.NODE_ENV = prev;
  }
});
