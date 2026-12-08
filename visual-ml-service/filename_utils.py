"""
ShaadiSahulat - UUID-based Filename Utilities
=============================================
Single source of truth for seller image filenames and their storage.

Images are written under config.UPLOADS_DIR:
  - production: a Railway Volume (VISUAL_ML_DATA_ROOT or RAILWAY_VOLUME_MOUNT_PATH),
    so they survive restarts and redeploys;
  - local development: visual-ml-service/uploads (unchanged).
They are served by this service's /images/<relative_path> route (and publicly
through the API's /images proxy). MongoDB stores only RELATIVE references
(relative_path, image_url "/images/…"), never absolute server paths.

With STORAGE_REQUIRE_PERSISTENT=true and no persistent root configured,
uploads fail with StorageError(503) instead of using temporary container disk.
"""

import io
import os
import uuid
from datetime import datetime

from PIL import Image

from config import UPLOADS_DIR, DATA_ROOT_PERSISTENT


class StorageError(Exception):
    """Client-safe storage failure with an HTTP status."""

    def __init__(self, message: str, status: int = 500, code: str = "STORAGE_ERROR"):
        super().__init__(message)
        self.status = status
        self.code = code


ALLOWED_IMAGE_FORMATS = {"JPEG": ".jpg", "PNG": ".png", "WEBP": ".webp"}


def requires_persistent() -> bool:
    return (os.environ.get("STORAGE_REQUIRE_PERSISTENT") or "").strip().lower() == "true"


def ensure_storage_available() -> None:
    """Raise StorageError(503) when persistent storage is required but not configured."""
    if requires_persistent() and not DATA_ROOT_PERSISTENT:
        raise StorageError("File storage is not configured.", 503, "STORAGE_NOT_CONFIGURED")


def validate_image_bytes(data: bytes) -> str:
    """
    Check the real file content (not the browser-declared type).
    Returns the extension for the detected format; raises ValueError otherwise.
    """
    if not data:
        raise ValueError("The uploaded file is empty.")
    try:
        with Image.open(io.BytesIO(data)) as im:
            fmt = (im.format or "").upper()
            im.verify()
    except Exception:
        raise ValueError("The file is not a valid JPG, PNG or WebP image.") from None
    if fmt not in ALLOWED_IMAGE_FORMATS:
        raise ValueError("The file is not a valid JPG, PNG or WebP image.")
    return ALLOWED_IMAGE_FORMATS[fmt]


def generate_image_record(
    original_name: str,
    category: str,
    product_id: str,
    is_primary: bool = False,
) -> dict:
    """
    Create a complete image record dict and prepare the destination path.

    Returns dict with keys:
        image_id, original_name, stored_filename, relative_path, abs_path,
        image_url, is_primary, uploaded_at
    (abs_path is for this request only — use persisted_record() before saving to MongoDB.)
    """
    image_id  = str(uuid.uuid4())
    ext       = _safe_ext(original_name)
    stored_fn = f"{image_id}{ext}"

    # Directory: uploads/{category}/{product_id}/
    rel_dir   = os.path.join(category, product_id)
    rel_path  = os.path.join(rel_dir, stored_fn).replace("\\", "/")
    abs_dir   = os.path.join(UPLOADS_DIR, rel_dir)
    abs_path  = os.path.join(abs_dir, stored_fn)

    os.makedirs(abs_dir, exist_ok=True)

    return {
        "image_id":        image_id,
        "original_name":   original_name,
        "stored_filename": stored_fn,
        "relative_path":   rel_path,
        "abs_path":        abs_path,
        "image_url":       f"/images/{rel_path}",
        "is_primary":      is_primary,
        "uploaded_at":     datetime.utcnow().isoformat(),
    }


def save_image_bytes(record: dict, image_bytes: bytes) -> None:
    """Write image bytes under UPLOADS_DIR (temp name + rename, so no half-written files)."""
    ensure_storage_available()
    tmp = f"{record['abs_path']}.{os.getpid()}.tmp"
    try:
        with open(tmp, "wb") as fh:
            fh.write(image_bytes)
        os.replace(tmp, record["abs_path"])
    except Exception:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def persisted_record(record: dict) -> dict:
    """Copy of an image record for MongoDB: never store server file-system paths."""
    return {k: v for k, v in record.items() if k != "abs_path"}


def delete_image_file(record: dict) -> bool:
    """
    Delete a stored image. Returns True if a file was removed.
    Only files inside UPLOADS_DIR are ever removed (old records may carry an
    abs_path from another machine; the relative_path is tried next). Files
    bundled with the code are never deleted.
    """
    base = os.path.realpath(UPLOADS_DIR)
    candidates = [record.get("abs_path")]
    if record.get("relative_path"):
        candidates.append(os.path.join(UPLOADS_DIR, record["relative_path"]))
    for path in candidates:
        if not path:
            continue
        real = os.path.realpath(path)
        if real.startswith(base + os.sep) and os.path.isfile(real):
            os.remove(real)
            return True
    return False


def product_image_dir(category: str, product_id: str) -> str:
    """Return absolute path to the product's image directory."""
    return os.path.join(UPLOADS_DIR, category, product_id)


def _safe_ext(filename: str) -> str:
    """Return lowercase extension including dot, defaulting to .jpg."""
    _, ext = os.path.splitext(filename)
    ext = ext.lower()
    allowed = {".jpg", ".jpeg", ".png", ".webp"}
    return ext if ext in allowed else ".jpg"
