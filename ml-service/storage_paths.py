"""
Where ml-service reads and writes its dataset and model files.

The dataset grows at runtime (/ml/add-user appends every saved dowry profile) and
/ml/init or /ml/retrain rewrite the K-Means model files, so in production they
must live on persistent storage (a Railway Volume):

  1. ML_DATA_ROOT                explicit path, e.g. /data
  2. RAILWAY_VOLUME_MOUNT_PATH   set by Railway when a volume is attached
  3. (neither)                   the bundled data/ and models/ folders (local development)

With a persistent root, the files bundled with the code are copied into
<root>/data and <root>/models on first start ONLY if they are missing — existing
files on the volume are never overwritten.
"""
import os
import shutil

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
BUNDLED_DATA_DIR = os.path.join(BASE_DIR, "data")
BUNDLED_MODEL_DIR = os.path.join(BASE_DIR, "models")


def _resolve_root():
    explicit = (os.environ.get("ML_DATA_ROOT") or "").strip()
    if explicit:
        return os.path.abspath(explicit), "ML_DATA_ROOT"
    volume = (os.environ.get("RAILWAY_VOLUME_MOUNT_PATH") or "").strip()
    if volume:
        return os.path.abspath(volume), "RAILWAY_VOLUME_MOUNT_PATH"
    return None, "project"


ROOT, SOURCE = _resolve_root()
PERSISTENT = ROOT is not None
DATA_DIR = os.path.join(ROOT, "data") if PERSISTENT else BUNDLED_DATA_DIR
MODEL_DIR = os.path.join(ROOT, "models") if PERSISTENT else BUNDLED_MODEL_DIR
CSV_PATH = os.path.join(DATA_DIR, "user_profiles_synthetic.csv")


def seed_from_bundle() -> list:
    """Copy bundled files into the persistent root if (and only if) they are missing."""
    copied = []
    if not PERSISTENT:
        return copied
    for src_dir, dst_dir in ((BUNDLED_DATA_DIR, DATA_DIR), (BUNDLED_MODEL_DIR, MODEL_DIR)):
        os.makedirs(dst_dir, exist_ok=True)
        if not os.path.isdir(src_dir):
            continue
        for name in sorted(os.listdir(src_dir)):
            src, dst = os.path.join(src_dir, name), os.path.join(dst_dir, name)
            if os.path.isfile(src) and not os.path.exists(dst):
                shutil.copy2(src, dst)
                copied.append(os.path.relpath(dst, ROOT).replace("\\", "/"))
    return copied


SEEDED = seed_from_bundle()


def storage_info() -> dict:
    return {"root": ROOT or BASE_DIR, "source": SOURCE, "persistent": PERSISTENT,
            "data_dir": DATA_DIR, "model_dir": MODEL_DIR, "seeded": SEEDED}
