"""
Production hardening for visual-ml-service (run with the visual-ml venv, from the repo root):
    <visual-ml venv>/python tests/ml/test_visual_ml_hardening.py

1. A failing MongoDB index setup never fails requests (/health keeps answering) and is retried
   at most once a minute.
2. Visual search skips stored embeddings of a different size (legacy 128-dim) instead of crashing.
3. serve.py starts listening immediately and warms the model up in the background.
No database and no outside network: MongoDB helpers are stubbed; the serve.py test uses 127.0.0.1.
"""
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SERVICE_DIR = os.path.join(ROOT, "visual-ml-service")
VOLUME = tempfile.mkdtemp(prefix="ss-hardening-")
for k in ("STORAGE_REQUIRE_PERSISTENT", "RAILWAY_VOLUME_MOUNT_PATH", "VISUAL_ML_URL"):
    os.environ.pop(k, None)
os.environ.update({"VISUAL_ML_DATA_ROOT": VOLUME, "MONGODB_URI": "mongodb://127.0.0.1:9/never-used",
                   "INTERNAL_API_SECRET": "test-secret", "VISUAL_ML_WARMUP": "false"})
os.chdir(SERVICE_DIR)
sys.path.insert(0, SERVICE_DIR)

import numpy as np  # noqa: E402

import embedding_index  # noqa: E402
import seller_routes as sr  # noqa: E402
import app as service  # noqa: E402

H = {"X-Internal-Secret": "test-secret"}


class IndexSetup(unittest.TestCase):
    def setUp(self):
        for k in ("_seller_indexes_done", "_seller_indexes_tried_at"):
            if hasattr(service.app, k):
                delattr(service.app, k)
        self.calls = 0
        self.orig_idx, self.orig_stats = sr.ensure_seller_indexes, service.get_index_stats
        service.get_index_stats = lambda: {"index_exists": True, "total_products": 0, "seller_products": 0, "tfidf_fitted": False}

    def tearDown(self):
        sr.ensure_seller_indexes, service.get_index_stats = self.orig_idx, self.orig_stats

    def test_failing_index_setup_never_fails_requests_and_is_throttled(self):
        def boom():
            self.calls += 1
            raise RuntimeError("index build failed")
        sr.ensure_seller_indexes = boom
        client = service.app.test_client()
        for _ in range(3):
            r = client.get("/health", headers=H)
            self.assertEqual(r.status_code, 200)
            self.assertEqual(r.get_json()["status"], "ok")
        self.assertEqual(self.calls, 1, "retried at most once a minute, not on every request")
        service.app._seller_indexes_tried_at -= 61  # a minute later
        client.get("/health", headers=H)
        self.assertEqual(self.calls, 2)

    def test_successful_setup_runs_once(self):
        def ok():
            self.calls += 1
        sr.ensure_seller_indexes = ok
        client = service.app.test_client()
        for _ in range(3):
            self.assertEqual(client.get("/health", headers=H).status_code, 200)
        self.assertEqual(self.calls, 1)
        self.assertTrue(service.app._seller_indexes_done)


class HealthCache(unittest.TestCase):
    def test_health_does_not_hit_mongodb_on_every_call_and_survives_failures(self):
        calls = []
        orig = service.get_index_stats
        def failing():
            calls.append(1)
            raise RuntimeError("database unreachable")
        service.get_index_stats = failing
        service._HEALTH_STATS.update(at=-1e9, value=None)
        sr_orig = sr.ensure_seller_indexes
        sr.ensure_seller_indexes = lambda: None
        try:
            client = service.app.test_client()
            for _ in range(5):
                r = client.get("/health", headers=H)
                self.assertEqual(r.status_code, 200)
                self.assertEqual(r.get_json()["index_built"], False)
            self.assertEqual(len(calls), 1, "index stats looked up once per 30 s, not per request")
            service._HEALTH_STATS["at"] -= 31
            client.get("/health", headers=H)
            self.assertEqual(len(calls), 2)
        finally:
            service.get_index_stats, sr.ensure_seller_indexes = orig, sr_orig
            service._HEALTH_STATS.update(at=-1e9, value=None)


class SearchDimensions(unittest.TestCase):
    def test_mismatched_embeddings_are_skipped_not_fatal(self):
        rng = np.random.default_rng(1)
        good = rng.random(1280).tolist()
        base = {"title": "x", "category": "bridal_lehenga", "item_type": "bridal_lehenga", "color_info": {}, "tfidf_vector": {},
                "price": 1000, "availability_status": "available", "major_category": "wedding_dress", "images": [], "image_url": "/images/x.jpg"}
        saved = embedding_index._cache["products"]
        embedding_index._cache["products"] = [
            {**base, "product_id": "legacy128", "image_embedding": rng.random(128).tolist()},
            {**base, "product_id": "ok1280", "image_embedding": good},
        ]
        try:
            results = embedding_index.hybrid_search(good, {}, None, None, top_k=5)
        finally:
            embedding_index._cache["products"] = saved
        ids = [r.get("product_id") for r in results]
        self.assertIn("ok1280", ids)
        self.assertNotIn("legacy128", ids)


class ServeWarmup(unittest.TestCase):
    def test_server_answers_health_while_model_warms_up(self):
        with socket.socket() as s:
            if s.connect_ex(("127.0.0.1", 5002)) == 0:
                self.skipTest("port 5002 busy")
        env = {**os.environ, "VISUAL_ML_WARMUP": "true", "VISUAL_ML_HOST": "127.0.0.1", "PYTHONUNBUFFERED": "1"}
        proc = subprocess.Popen([sys.executable, "serve.py"], cwd=SERVICE_DIR, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        lines, health = [], None
        try:
            deadline = time.time() + 240
            while time.time() < deadline:
                line = proc.stdout.readline()
                if not line:
                    break
                lines.append(line.strip())
                if "[server]" in line and health is None:
                    for _ in range(20):
                        try:
                            req = urllib.request.Request("http://127.0.0.1:5002/health", headers=H)
                            health = (time.time(), json.loads(urllib.request.urlopen(req, timeout=60).read()))
                            break
                        except Exception:
                            time.sleep(0.5)
                if "[warmup]" in line:
                    warm = time.time()
                    break
            else:
                warm = None
        finally:
            proc.terminate()
            proc.wait(timeout=20)
        out = "\n".join(lines)
        self.assertIsNotNone(health, out[-1500:])
        self.assertEqual(health[1]["status"], "ok")
        self.assertIn("[warmup] model loaded", out, out[-1500:])
        self.assertLessEqual(health[0], warm, "health answered before (not after) the warm-up finished")


if __name__ == "__main__":
    unittest.main(verbosity=2)
