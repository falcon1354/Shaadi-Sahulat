/**
 * visualClient.getRecommendation error mapping (no network, no database).
 * When the visual ML service cannot be reached — refused, DNS failure (missing
 * private-network service), reset, or timeout — the result must be a
 * "service down" error (controller → HTTP 503) that never reveals the
 * internal service URL.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.VISUAL_ML_URL = "http://visual-ml.railway.internal:5002";
const axios = require("axios");
const visualClient = require("../../services/visualClient");

const realPost = axios.post;
test.after(() => { axios.post = realPost; });

function failWith(err) {
  axios.post = async () => { throw err; };
  return visualClient.getRecommendation(Buffer.from("x"), "q.jpg", "image/jpeg");
}
const netErr = (code, message = code) => Object.assign(new Error(message), { code });

for (const code of ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ETIMEDOUT", "ECONNABORTED"]) {
  test(`${code} → service-down error without the internal URL`, async () => {
    const r = await failWith(netErr(code));
    assert.equal(r.status, "error");
    assert.equal(r.stage, "service");
    assert.match(r.reason, /unavailable/i);
    const s = JSON.stringify(r);
    assert.ok(!s.includes("railway.internal") && !("service_url" in r), "internal URL must not be exposed");
  });
}

test("axios timeout message (no code) is also treated as service down", async () => {
  const r = await failWith(new Error("timeout of 30000ms exceeded"));
  assert.equal(r.stage, "service");
});

test("the controller's service-down check classifies these as 503", async () => {
  const r = await failWith(netErr("ENOTFOUND"));
  const isServiceDown = r?.stage === "service" || /not running|unavailable|PyTorch|torch/i.test(String(r?.reason || ""));
  assert.equal(isServiceDown, true);
});

test("a JSON error from the ML service is still passed through unchanged", async () => {
  const body = { status: "error", stage: "validation", reason: "Not a wedding dress image" };
  const r = await failWith(Object.assign(new Error("Bad Request"), { response: { status: 400, data: body } }));
  assert.deepEqual(r, body);
});
