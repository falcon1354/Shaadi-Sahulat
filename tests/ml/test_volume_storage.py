"""
Volume storage for visual-ml-service and ml-service (no network, no database).

A temporary directory plays the Railway Volume (VISUAL_ML_DATA_ROOT / ML_DATA_ROOT).
The REAL seller upload/delete routes and the /images route run through Flask's
test client; only the MongoDB helpers are stubbed. Restart and configuration
scenarios run in separate Python processes (paths are fixed at start-up).

Run from the repository root:
    <visual-ml venv>/python tests/ml/test_volume_storage.py visual-ml-service
    <ml-service venv>/python tests/ml/test_volume_storage.py ml-service
"""
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

SERVICE = sys.argv.pop(1) if len(sys.argv) > 1 else "visual-ml-service"
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SERVICE_DIR = os.path.join(ROOT, SERVICE)
VOLUME = tempfile.mkdtemp(prefix="ss-pyvol-")
for k in ("STORAGE_REQUIRE_PERSISTENT", "RAILWAY_VOLUME_MOUNT_PATH", "VISUAL_ML_DATA_ROOT", "ML_DATA_ROOT"):
    os.environ.pop(k, None)
os.environ["VISUAL_ML_DATA_ROOT" if SERVICE == "visual-ml-service" else "ML_DATA_ROOT"] = VOLUME
os.environ.setdefault("MONGODB_URI", "mongodb://127.0.0.1:9/never-used")
os.environ["INTERNAL_API_SECRET"] = "test-secret"
os.chdir(SERVICE_DIR)
sys.path.insert(0, SERVICE_DIR)


def run_new_process(code: str, env: dict) -> dict:
    """Run code in a NEW Python process (= a service restart); returns its last JSON line."""
    base = {k: v for k, v in os.environ.items() if k not in
            ("STORAGE_REQUIRE_PERSISTENT", "RAILWAY_VOLUME_MOUNT_PATH", "VISUAL_ML_DATA_ROOT", "ML_DATA_ROOT")}
    base.update(env)
    r = subprocess.run([sys.executable, "-c", code], cwd=SERVICE_DIR, env=base, capture_output=True, text=True, timeout=180)
    if r.returncode != 0:
        raise AssertionError(r.stderr[-1500:])
    return json.loads(r.stdout.strip().splitlines()[-1])


# ══════════════════════════════════════════════════════════════════════════
if SERVICE == "visual-ml-service":
    from PIL import Image

    import config
    import filename_utils as fu
    import mongo_seller
    import price_stats
    import seller_routes as sr
    import tryon_generator as tg

    def png(size=(8, 8)):
        b = io.BytesIO()
        Image.new("RGB", size, (200, 30, 60)).save(b, format="PNG")
        return b.getvalue()

    PNG = png()
    STATE = {"products": {}, "deleted": [], "fail_embeddings": False}

    def _no_db(*_a, **_k):
        raise RuntimeError("no database in tests")

    mongo_seller._get_db = _no_db
    sr.ensure_seller_indexes = lambda: None
    sr.get_seller = lambda sid: {"seller_id": sid, "name": "Test", "city": "Lahore"} if sid == "SELLER_T" else None

    def _create(**kw):
        pid = f"sp_vol{len(STATE['products']) + 1}"
        STATE["products"][pid] = {"product_id": pid, **kw}
        return {"product_id": pid}

    def _update(pid, images, *_a):
        if STATE["fail_embeddings"]:
            raise RuntimeError("simulated failure after files were written")
        STATE["products"][pid]["images"] = images

    def _delete(pid):
        STATE["deleted"].append(pid)
        return STATE["products"].pop(pid, None)

    sr.create_product, sr.update_product_embeddings, sr.delete_product = _create, _update, _delete
    REAL_REBUILD = price_stats.rebuild_price_stats
    price_stats.rebuild_price_stats = lambda *a, **k: {}

    import app as service  # real Flask app (blueprints + /images route)
    client = service.app.test_client()
    H = {"X-Internal-Secret": "test-secret"}

    def upload(*files, **form):
        data = {"seller_id": "SELLER_T", "title": "Sofa", "description": "Five seater sofa set",
                "major_category": "furniture", "subcategory": "sofa_set", "price": "50000"}
        data.update(form)
        data["images"] = [(io.BytesIO(b), n, t) for (b, n, t) in files]
        return client.post("/seller/product", data=data, content_type="multipart/form-data", headers=H)

    def vol_files():
        up = os.path.join(VOLUME, "uploads")
        return sorted(os.path.relpath(os.path.join(d, f), up).replace("\\", "/")
                      for d, _, fs in os.walk(up) for f in fs) if os.path.isdir(up) else []

    class Paths(unittest.TestCase):
        def test_data_root_resolution(self):
            self.assertEqual((config.DATA_ROOT, config.DATA_ROOT_SOURCE, config.DATA_ROOT_PERSISTENT),
                             (os.path.abspath(VOLUME), "VISUAL_ML_DATA_ROOT", True))
            self.assertEqual(config.UPLOADS_DIR, os.path.join(os.path.abspath(VOLUME), "uploads"))
            code = "import config, json; print(json.dumps([config.DATA_ROOT, config.DATA_ROOT_SOURCE, config.DATA_ROOT_PERSISTENT, config.UPLOADS_DIR]))"
            v = tempfile.mkdtemp()
            try:
                self.assertEqual(run_new_process(code, {"RAILWAY_VOLUME_MOUNT_PATH": v}),
                                 [os.path.abspath(v), "RAILWAY_VOLUME_MOUNT_PATH", True, os.path.join(os.path.abspath(v), "uploads")])
            finally:
                shutil.rmtree(v, ignore_errors=True)
            local = run_new_process(code, {})
            self.assertEqual(local, [SERVICE_DIR, "project", False, os.path.join(SERVICE_DIR, "uploads")],
                             "local development paths unchanged")

        def test_runtime_data_goes_to_the_volume(self):
            import dowry_routes
            self.assertTrue(dowry_routes.PROFILES_DIR.startswith(os.path.abspath(VOLUME)))
            self.assertTrue(price_stats.MARKET_PRICES_FILE.startswith(os.path.abspath(VOLUME)))

        def test_market_prices_read_bundled_copy_without_db_rebuild(self):
            called = []
            orig = price_stats.rebuild_price_stats
            price_stats.rebuild_price_stats = lambda *a, **k: called.append(1) or {}
            try:
                self.assertFalse(os.path.exists(price_stats.MARKET_PRICES_FILE), "volume copy absent")
                data = price_stats.load_market_prices()
                self.assertIn("categories", data)
                self.assertEqual(called, [], "an empty volume never triggers a MongoDB rebuild")
            finally:
                price_stats.rebuild_price_stats = orig

    class FakeCollection:
        def __init__(self, log, name, docs=()):
            self.log, self.name, self.docs = log, name, list(docs)

        def find(self, *_a, **_k):
            self.log.append(("find", self.name))
            return iter(self.docs)

        def delete_many(self, *_a, **_k):
            self.log.append(("delete_many", self.name))

        def insert_many(self, docs, *_a, **_k):
            self.log.append(("insert_many", self.name))

    class FakeDb:
        def __init__(self, products):
            self.log = []
            self.products = products

        def __getitem__(self, name):
            return FakeCollection(self.log, name, self.products if name == "seller_products" else ())

    class PriceStats(unittest.TestCase):
        PRODUCTS = [{"major_category": "furniture", "subcategory": "sofa_set", "item_type": "", "price": 50000,
                     "availability_status": "available", "marketplace_type": "new"},
                    {"major_category": "furniture", "subcategory": "sofa_set", "item_type": "", "price": 70000,
                     "availability_status": "available", "marketplace_type": "new"}]

        def tearDown(self):
            try:
                os.remove(price_stats.MARKET_PRICES_FILE)
            except OSError:
                pass

        def test_seller_upload_path_reads_only_and_writes_json_to_volume(self):
            db = FakeDb(self.PRODUCTS)
            payload = REAL_REBUILD(db)  # default = what seller uploads and ?refresh=1 use
            self.assertEqual(db.log, [("find", "seller_products")], "read-only: no delete_many / insert_many")
            self.assertTrue(price_stats.MARKET_PRICES_FILE.startswith(os.path.abspath(VOLUME)))
            with open(price_stats.MARKET_PRICES_FILE, encoding="utf-8") as fh:
                self.assertEqual(json.load(fh)["categories"].keys(), payload["categories"].keys())
            self.assertEqual([f for f in os.listdir(os.path.dirname(price_stats.MARKET_PRICES_FILE)) if f.endswith(".tmp")], [],
                             "atomic write leaves no temp file")

        def test_db_collection_written_only_when_explicitly_requested(self):
            db = FakeDb(self.PRODUCTS)
            REAL_REBUILD(db, write_db=True)  # manual scraper / CLI tools only
            self.assertEqual(db.log, [("find", "seller_products"), ("delete_many", "category_price_stats"),
                                      ("insert_many", "category_price_stats")])

        def test_seller_upload_route_calls_rebuild_without_write_db(self):
            import inspect
            src = inspect.getsource(sr.upload_product)
            self.assertIn("rebuild_price_stats()", src)
            self.assertNotIn("write_db", src)

    class SellerUploads(unittest.TestCase):
        def setUp(self):
            STATE.update(products={}, deleted=[], fail_embeddings=False)
            shutil.rmtree(os.path.join(VOLUME, "uploads"), ignore_errors=True)

        def test_upload_retrieve_delete(self):
            r = upload((PNG, "a.png", "image/png"), (PNG, "b.png", "image/png"))
            self.assertEqual(r.status_code, 201, r.get_json())
            body = r.get_json()
            self.assertEqual(set(body), {"success", "product_id", "major_category", "images_saved", "embeddings_extracted", "status"})
            images = STATE["products"][body["product_id"]]["images"]
            self.assertEqual(len(vol_files()), 2, "both files on the volume")
            for img in images:
                self.assertTrue(img["image_url"].startswith("/images/furniture/"))
                self.assertNotIn("abs_path", img, "no server paths stored in MongoDB")
                got = client.get(img["image_url"])
                self.assertEqual(got.status_code, 200)
                self.assertEqual(got.data, PNG)
                got.close()
            doc = STATE["products"][body["product_id"]]
            sr.delete_product = lambda pid: doc
            try:
                d = client.delete(f"/seller/product/{body['product_id']}", headers=H)
            finally:
                sr.delete_product = _delete
            self.assertEqual(d.get_json()["files_deleted"], 2)
            self.assertEqual(vol_files(), [])

        def test_failure_rolls_back_files_and_product(self):
            STATE["fail_embeddings"] = True
            r = upload((PNG, "a.png", "image/png"))
            self.assertEqual(r.status_code, 500)
            self.assertEqual(STATE["products"], {})
            self.assertEqual(len(STATE["deleted"]), 1)
            self.assertEqual([f for f in vol_files() if not f.endswith(".tmp")], [], "no orphan files")
            self.assertEqual([f for f in vol_files() if f.endswith(".tmp")], [], "no temp files")

        def test_invalid_images_create_nothing(self):
            self.assertEqual(upload((b"<script>x</script>", "e.jpg", "image/jpeg")).status_code, 400)
            big = PNG + b"\0" * (sr.MAX_UPLOAD_SIZE_MB * 1024 * 1024)
            self.assertEqual(upload((big, "big.png", "image/png")).status_code, 413)
            self.assertEqual((STATE["products"], vol_files()), ({}, []))

        def test_delete_never_touches_files_outside_the_volume(self):
            outside = os.path.join(tempfile.gettempdir(), "ss-keep.txt")
            with open(outside, "w") as fh:
                fh.write("keep")
            try:
                self.assertFalse(fu.delete_image_file({"abs_path": outside}))
                self.assertFalse(fu.delete_image_file({"relative_path": "../../ss-keep.txt"}))
                self.assertTrue(os.path.exists(outside))
            finally:
                os.remove(outside)

        def test_images_route_rejects_traversal(self):
            for bad in ("/images/../app.py", "/images/..%2fapp.py", "/images/furniture/../../config.py"):
                r = client.get(bad)
                self.assertIn(r.status_code, (400, 404), bad)
                r.close()

    class RestartAndConfig(unittest.TestCase):
        def test_restart_safe_upload(self):
            v = tempfile.mkdtemp()
            try:
                env = {"RAILWAY_VOLUME_MOUNT_PATH": v}
                first = run_new_process(
                    "import json, filename_utils as fu\n"
                    "r = fu.generate_image_record('a.png', 'furniture', 'sp_restart', True)\n"
                    "fu.save_image_bytes(r, b'image-bytes')\n"
                    "print(json.dumps(fu.persisted_record(r)))", env)
                self.assertNotIn("abs_path", first)
                second = run_new_process(
                    "import json, os, config\n"
                    f"p = os.path.join(config.UPLOADS_DIR, {first['relative_path']!r})\n"
                    "print(json.dumps([os.path.isfile(p), open(p, 'rb').read().decode()]))", env)
                self.assertEqual(second, [True, "image-bytes"], "file written before the restart is found after it")
            finally:
                shutil.rmtree(v, ignore_errors=True)

        def test_require_persistent_without_volume_is_503(self):
            res = run_new_process(
                "import json, filename_utils as fu, config\n"
                "try:\n    fu.ensure_storage_available(); out=['ok']\n"
                "except fu.StorageError as e:\n    out=[e.status, e.code, str(e)]\n"
                "out.append(config.storage_info()['uploads_allowed']); print(json.dumps(out))",
                {"STORAGE_REQUIRE_PERSISTENT": "true"})
            self.assertEqual(res, [503, "STORAGE_NOT_CONFIGURED", "File storage is not configured.", False])

    class TryOnPrivacy(unittest.TestCase):
        def test_tryon_results_and_inputs_are_not_stored(self):
            before = vol_files()
            name, url = tg.save_tryon_image(Image.new("RGB", (16, 16)))
            self.assertTrue(url.startswith("data:image/jpeg;base64,"))
            self.assertFalse(tg._kling_image_payload(PNG).startswith("http"))
            self.assertEqual(vol_files(), before, "nothing written to the volume")

# ══════════════════════════════════════════════════════════════════════════
else:  # ml-service
    BUNDLED = {"data": sorted(os.listdir(os.path.join(SERVICE_DIR, "data"))),
               "models": sorted(os.listdir(os.path.join(SERVICE_DIR, "models")))}

    class MlServiceStorage(unittest.TestCase):
        def test_seeds_empty_volume_then_never_overwrites(self):
            v = tempfile.mkdtemp()
            try:
                env = {"ML_DATA_ROOT": v}
                code = "import json, storage_paths as s; print(json.dumps(s.storage_info()))"
                first = run_new_process(code, env)
                self.assertTrue(first["persistent"])
                self.assertEqual(sorted(os.listdir(os.path.join(v, "data"))), BUNDLED["data"])
                self.assertEqual(sorted(os.listdir(os.path.join(v, "models"))), BUNDLED["models"])
                csv = os.path.join(v, "data", "user_profiles_synthetic.csv")
                with open(csv, "a", encoding="utf-8") as fh:
                    fh.write("LEARNED-ROW\n")  # data that grew at runtime
                second = run_new_process(code, env)
                self.assertEqual(second["seeded"], [], "restart copies nothing")
                with open(csv, encoding="utf-8") as fh:
                    self.assertTrue(fh.read().endswith("LEARNED-ROW\n"), "runtime data survives the restart")
            finally:
                shutil.rmtree(v, ignore_errors=True)

        def test_prediction_works_from_the_volume_copies(self):
            v = tempfile.mkdtemp()
            try:
                res = run_new_process(
                    "import json, storage_paths as s, predictor\n"
                    "r = predictor.predict_adjustment(monthly_income=150000, total_savings=600000, unmarried_children=2, youngest_unmarried_age=22)\n"
                    "print(json.dumps({'model_dir': s.MODEL_DIR, 'ok': 'adjustment_factor' in r}))", {"ML_DATA_ROOT": v})
                self.assertTrue(res["model_dir"].startswith(os.path.abspath(v)))
                self.assertTrue(res["ok"])
            finally:
                shutil.rmtree(v, ignore_errors=True)

        def test_repeated_dataset_appends_stay_aligned(self):
            v = tempfile.mkdtemp()
            try:
                res = run_new_process(
                    "import csv, json, storage_paths as s, dataset_generator as dg\n"
                    "row = {'monthly_income': 180000, 'total_savings': 900000, 'user_id': 'ignored'}\n"
                    "ids = [dg.append_user_to_dataset(dict(row)) for _ in range(3)]\n"
                    "rows = list(csv.DictReader(open(s.CSV_PATH, encoding='utf-8')))\n"
                    "print(json.dumps({'ids': ids, 'tail': [[r['user_id'], r['monthly_income']] for r in rows[-3:]]}))",
                    {"ML_DATA_ROOT": v})
                n = [int(i.split("-")[1]) for i in res["ids"]]
                self.assertEqual(n, [n[0], n[0] + 1, n[0] + 2], "ids keep incrementing (second save used to crash)")
                self.assertEqual(res["tail"], [[i, "180000"] for i in res["ids"]], "columns aligned with the header")
            finally:
                shutil.rmtree(v, ignore_errors=True)

        def test_local_development_uses_bundled_folders(self):
            res = run_new_process("import json, storage_paths as s; print(json.dumps([s.PERSISTENT, s.DATA_DIR, s.MODEL_DIR, s.SEEDED]))", {})
            self.assertEqual(res, [False, os.path.join(SERVICE_DIR, "data"), os.path.join(SERVICE_DIR, "models"), []])


if __name__ == "__main__":
    try:
        unittest.main(verbosity=2)
    finally:
        shutil.rmtree(VOLUME, ignore_errors=True)
