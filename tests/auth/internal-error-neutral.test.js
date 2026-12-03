/**
 * lib/flaskHttp.js — network errors from INTERNAL service calls must not carry the
 * internal host/IP in error.message (many handlers return error.message to clients).
 * Uses real local failures: a closed loopback port (ECONNREFUSED) and a reserved
 * ".invalid" hostname (ENOTFOUND, RFC 2606 — never resolves). No external traffic.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const axios = require("axios");
const flaskHttp = require("../../lib/flaskHttp");

async function closedPort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}
const LEAK = /127\.0\.0\.1|\.invalid|ECONNREFUSED|ENOTFOUND|getaddrinfo|:\d{2,5}\b/;

test("refused connection to the visual ML origin → neutral message, code kept", async () => {
  const port = await closedPort();
  process.env.VISUAL_ML_URL = `http://127.0.0.1:${port}`;
  const err = await axios.get(`http://127.0.0.1:${port}/health`, { timeout: 3000 }).catch((e) => e);
  assert.equal(err.code, "ECONNREFUSED");
  assert.equal(err.message, "Internal service unavailable.");
  assert.ok(!LEAK.test(err.message));
  assert.match(err.internalMessage, /ECONNREFUSED/, "original kept for server logs");
  assert.ok(!Object.keys(err).includes("internalMessage"), "not enumerable → not serialised");
});

test("DNS failure for the ML service origin → neutral message, code kept", async () => {
  process.env.ML_SERVICE_URL = "http://ml-service.invalid:5001";
  const err = await axios.get("http://ml-service.invalid:5001/health", { timeout: 5000 }).catch((e) => e);
  assert.ok(["ENOTFOUND", "EAI_AGAIN"].includes(err.code), `code ${err.code}`);
  assert.equal(err.message, "Internal service unavailable.");
});

test("timeout to an internal origin → neutral timeout message", async () => {
  const srv = net.createServer(() => {}); // accepts, never answers
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  process.env.VISUAL_ML_URL = `http://127.0.0.1:${port}`;
  try {
    const err = await axios.get(`http://127.0.0.1:${port}/slow`, { timeout: 300 }).catch((e) => e);
    assert.equal(err.message, "Internal service request timeout.");
    assert.ok(/timeout/i.test(err.message));
  } finally {
    srv.close();
  }
});

test("the dedicated flaskHttp instance is covered too", async () => {
  const port = await closedPort();
  process.env.VISUAL_ML_URL = `http://127.0.0.1:${port}`;
  process.env.INTERNAL_API_SECRET ||= "test-secret";
  const err = await flaskHttp.get("/health", { timeout: 3000 }).catch((e) => e);
  assert.equal(err.message, "Internal service unavailable.");
});

test("NON-internal hosts keep their original error (third parties unaffected)", async () => {
  process.env.VISUAL_ML_URL = "http://127.0.0.1:1";
  process.env.ML_SERVICE_URL = "http://127.0.0.1:2";
  const err = await axios.get("http://third-party.invalid/x", { timeout: 5000 }).catch((e) => e);
  assert.match(err.message, /third-party\.invalid|ENOTFOUND|EAI_AGAIN/);
});

test("errors WITH a response are left unchanged (Flask JSON errors still pass through)", () => {
  const e = Object.assign(new Error("Request failed with status code 400"), { response: { status: 400, data: { reason: "x" } } });
  flaskHttp.neutralizeInternalNetworkError(e);
  assert.equal(e.message, "Request failed with status code 400");
});
