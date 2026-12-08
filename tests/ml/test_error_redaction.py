"""
5xx error redaction + serve.py helpers for both Python services (no network, no DB).

Run from the repository root with each service's Python environment:
    python tests/ml/test_error_redaction.py visual-ml-service
    python tests/ml/test_error_redaction.py ml-service
"""
import os
import sys
import unittest

SERVICE = sys.argv.pop(1) if len(sys.argv) > 1 else "visual-ml-service"
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SERVICE_DIR = os.path.join(ROOT, SERVICE)
os.chdir(SERVICE_DIR)
sys.path.insert(0, SERVICE_DIR)
os.environ["INTERNAL_API_SECRET"] = "test-secret"
os.environ.setdefault("MONGODB_URI", "mongodb://127.0.0.1:9/never-used")

from flask import jsonify  # noqa: E402
import app as service  # noqa: E402
import serve  # noqa: E402

app = service.app
GENERIC = "Internal error in the ML service."
LEAKY = "ServerSelectionTimeoutError: mongodb.railway.internal:27017: [Errno -2] Name or service not known"


@app.route("/__test/5xx")
def _t5xx():
    return jsonify({"success": False, "error": LEAKY, "reason": "Visual recommendation failed: " + LEAKY,
                    "suggestion": "Start with npm run dev:visual on port 5002"}), 500


@app.route("/__test/4xx")
def _t4xx():
    return jsonify({"success": False, "error": "Missing field: savings"}), 400


@app.route("/__test/503-forbidden")
def _t503():
    return jsonify({"success": False, "error": "Forbidden"}), 503


@app.route("/__test/5xx-text")
def _t5xx_text():
    return "plain text " + LEAKY, 500


H = {"X-Internal-Secret": "test-secret"}


class Redaction(unittest.TestCase):
    def setUp(self):
        self.c = app.test_client()

    def test_5xx_json_is_generic(self):
        r = self.c.get("/__test/5xx", headers=H)
        self.assertEqual(r.status_code, 500)
        body = r.get_json()
        self.assertEqual(body["error"], GENERIC)
        if "reason" in body:
            self.assertEqual(body["reason"], GENERIC)
        self.assertNotIn("railway.internal", r.get_data(as_text=True))
        self.assertNotIn("5002", r.get_data(as_text=True))

    def test_4xx_message_kept(self):
        r = self.c.get("/__test/4xx", headers=H)
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.get_json()["error"], "Missing field: savings")

    def test_forbidden_kept(self):
        r = self.c.get("/__test/503-forbidden", headers=H)
        self.assertEqual(r.get_json()["error"], "Forbidden")

    def test_non_json_5xx_untouched(self):
        # Flask's own HTML/plain 5xx pages are not produced with exception text by these
        # services; non-JSON bodies are left as they are (documented limitation).
        r = self.c.get("/__test/5xx-text", headers=H)
        self.assertEqual(r.status_code, 500)

    def test_guard_still_first(self):
        r = self.c.get("/__test/5xx")  # no secret
        self.assertEqual(r.status_code, 401)

    def test_health_unaffected(self):
        r = self.c.get("/health")
        self.assertIn(r.status_code, (200, 500, 503))


class ServeHelpers(unittest.TestCase):
    def test_listen_address(self):
        self.assertEqual(serve.listen_address("::", 5002), "[::]:5002 0.0.0.0:5002")
        self.assertEqual(serve.listen_address("::1", 5002), "[::1]:5002")
        self.assertEqual(serve.listen_address("127.0.0.1", 5001), "127.0.0.1:5001")
        self.assertEqual(serve.listen_address("0.0.0.0", 5002), "0.0.0.0:5002")


if __name__ == "__main__":
    unittest.main(verbosity=2)
