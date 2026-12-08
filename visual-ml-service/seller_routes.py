"""
ShaadiSahulat - Seller API Blueprint (v2)
=========================================
Flask Blueprint mounted at /seller.

Endpoints (all require X-Internal-Secret from the Node backend — see internal_auth.py)
---------
POST  /seller/register                  — REMOVED (410); Node /api/auth/seller/register is the only entry point
POST  /seller/internal/create           — INTERNAL: create seller with Node-computed bcrypt hash (X-Internal-Secret)
POST  /seller/login                     — REMOVED (410); Node /api/auth/login verifies credentials
GET   /seller/profile/<seller_id>       — Get seller profile
GET   /seller/by-email?email=           — Look up seller by email
GET   /seller/categories                — Return full category tree (for UI)
POST  /seller/product                   — Upload product (all 6 categories)
GET   /seller/products?seller_id=&...   — List products (paginated, seller view)
GET   /seller/products/public?...       — List available products (buyer marketplace)
GET   /seller/product/<product_id>      — Get single product
PUT   /seller/product/<product_id>      — Update product metadata
DELETE /seller/product/<product_id>     — Delete product + filesystem images
"""

import re
from datetime import datetime
try:
    import torch
    import torchvision.transforms as transforms
    _HAS_TORCH = True
except ImportError:
    torch = None
    transforms = None
    _HAS_TORCH = False
from PIL import Image
from flask import Blueprint, request, jsonify, current_app

from config import (
    CATEGORY_IDS, MAX_UPLOAD_SIZE_MB, IMAGE_SIZE,
    MODEL_DIR, BACKBONE,
    SELLER_CATEGORY_TREE, SELLER_MAJOR_CATEGORY_IDS, WEDDING_DRESS_SUBCATEGORY_IDS,
)
from mongo_seller import (
    create_seller, get_seller, get_seller_by_email,
    create_product, update_product_embeddings,
    get_product, list_products, get_public_products, update_product, delete_product,
    ensure_seller_indexes,
)
from filename_utils import (
    generate_image_record, save_image_bytes, delete_image_file,
    validate_image_bytes, persisted_record, ensure_storage_available, StorageError,
)
from description_generator import generate_description
from tfidf_engine import description_to_tfidf_dict

seller_bp = Blueprint("seller", __name__, url_prefix="/seller")

# Image pre-processing transform (same as training/index)
_TRANSFORM = (
    transforms.Compose([
        transforms.Resize((IMAGE_SIZE, IMAGE_SIZE)),
        transforms.ToTensor(),
        transforms.Normalize(mean=[0.485, 0.456, 0.406], std=[0.229, 0.224, 0.225]),
    ]) if _HAS_TORCH else None
)

_ALLOWED_TYPES = {"image/jpeg", "image/jpg", "image/png", "image/webp"}


# ── Startup ────────────────────────────────────────────────────────────────

_INDEX_RETRY_SECONDS = 60


@seller_bp.before_app_request
def _setup_indexes():
    """
    Ensure MongoDB indexes exist on first request (idempotent).
    A failure (database briefly unreachable, conflicting data) is logged and retried at most
    once a minute; it never fails the request itself, so /health and every other route keep
    answering and Railway does not restart the service in a loop.
    """
    if getattr(current_app, "_seller_indexes_done", False):
        return
    import time
    now = time.monotonic()
    if now - getattr(current_app, "_seller_indexes_tried_at", -_INDEX_RETRY_SECONDS) < _INDEX_RETRY_SECONDS:
        return
    current_app._seller_indexes_tried_at = now
    try:
        ensure_seller_indexes()
        current_app._seller_indexes_done = True
    except Exception as exc:  # noqa: BLE001 — logged, retried later
        print(f"[seller] index setup failed, will retry: {type(exc).__name__}", flush=True)


# ── Seller Registration / Auth ─────────────────────────────────────────────

def _removed(replacement: str):
    return jsonify({
        "success": False,
        "code": "ENDPOINT_REMOVED",
        "error": f"This endpoint has been removed. Use {replacement}.",
    }), 410


@seller_bp.route("/register", methods=["POST"])
def register_seller():
    """Removed in Phase 2I — sellers register through Node (POST /api/auth/seller/register)."""
    return _removed("POST /api/auth/seller/register")


def _seller_type_rules(data: dict) -> tuple[str, int | None]:
    """Authoritative seller_type → max_listings rule (company = unlimited, else 5)."""
    seller_type = data.get("seller_type", "individual")
    if seller_type not in ("individual", "company"):
        seller_type = "individual"
    return seller_type, (None if seller_type == "company" else 5)


# ── Internal (Node auth service only) ───────────────────────────────────────
# Node/Express is the authentication authority. These routes are NOT a login
# mechanism: they only perform seller database operations on behalf of Node and
# require the shared INTERNAL_API_SECRET (X-Internal-Secret header).

_BCRYPT_RE = re.compile(r"^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$")
_AUTH_BOOL_FIELDS = ("email_verified",)
_AUTH_INT_FIELDS = ("token_version", "failed_logins")
_AUTH_DATE_FIELDS = ("password_changed_at", "last_login_at")


# Shared check (visual-ml-service/internal_auth.py). The app-wide before_request
# guard already enforces it; the route keeps an explicit check as defence in depth.
from internal_auth import internal_request_allowed as _internal_request_allowed


def _clean_auth_state(raw) -> dict:
    """Whitelist the auth sub-document Node may initialise (types enforced)."""
    raw = raw if isinstance(raw, dict) else {}
    auth = {}
    for key in _AUTH_BOOL_FIELDS:
        if isinstance(raw.get(key), bool):
            auth[key] = raw[key]
    for key in _AUTH_INT_FIELDS:
        value = raw.get(key)
        if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
            auth[key] = value
    for key in _AUTH_DATE_FIELDS:
        value = raw.get(key)
        if isinstance(value, str):
            try:
                auth[key] = datetime.fromisoformat(value.replace("Z", "+00:00"))
            except ValueError:
                pass
    auth.setdefault("token_version", 0)
    auth.setdefault("failed_logins", 0)
    return auth


@seller_bp.route("/internal/create", methods=["POST"])
def internal_create_seller():
    """Create a seller with a bcrypt hash computed by the Node auth service."""
    allowed, status = _internal_request_allowed()
    if not allowed:
        return jsonify({"success": False, "error": "Forbidden"}), status

    data = request.get_json(silent=True) or {}
    name          = data.get("name")
    email         = data.get("email")
    password_hash = data.get("password_hash")
    phone         = data.get("phone", "")
    city          = data.get("city", "")

    if not isinstance(name, str) or not name.strip():
        return jsonify({"success": False, "error": "name is required"}), 400
    if not isinstance(email, str) or "@" not in email:
        return jsonify({"success": False, "error": "valid email is required"}), 400
    if not isinstance(password_hash, str) or not _BCRYPT_RE.match(password_hash):
        return jsonify({"success": False, "error": "bcrypt password_hash is required"}), 400
    if not isinstance(phone, str) or not isinstance(city, str):
        return jsonify({"success": False, "error": "phone and city must be strings"}), 400

    seller_type, max_listings = _seller_type_rules(data)

    result = create_seller(
        name=name,
        email=email,
        phone=phone,
        city=city,
        seller_type=seller_type,
        max_listings=max_listings,
        category_restriction=None,
        password_hash=password_hash,
        auth=_clean_auth_state(data.get("auth")),
    )
    if result is None:
        return jsonify({"success": False, "error": "Database unavailable"}), 503
    if "error" in result:
        return jsonify({"success": False, "code": "EMAIL_IN_USE", "error": "Email already registered."}), 409
    return jsonify({"success": True, "seller": result}), 201


@seller_bp.route("/login", methods=["POST"])
def login_seller_route():
    """Removed in Phase 2I — Node is the only credential verifier (POST /api/auth/login)."""
    return _removed("POST /api/auth/login")


@seller_bp.route("/profile/<seller_id>", methods=["GET"])
def get_seller_profile(seller_id):
    doc = get_seller(seller_id)
    if not doc:
        return jsonify({"success": False, "error": "Seller not found"}), 404
    return jsonify({"success": True, "seller": doc})


@seller_bp.route("/by-email", methods=["GET"])
def seller_by_email():
    email = request.args.get("email", "").strip()
    if not email:
        return jsonify({"success": False, "error": "email query param required"}), 400
    doc = get_seller_by_email(email)
    if not doc:
        return jsonify({"success": False, "error": "Seller not found"}), 404
    return jsonify({"success": True, "seller": doc})


# ── Category Tree ──────────────────────────────────────────────────────────

@seller_bp.route("/categories", methods=["GET"])
def get_categories():
    """Return the full seller category tree for the upload form UI."""
    return jsonify({"success": True, "categories": SELLER_CATEGORY_TREE})


# ── Product Upload ─────────────────────────────────────────────────────────

@seller_bp.route("/product", methods=["POST"])
def upload_product():
    """
    Upload a new product with up to 5 images.

    multipart/form-data fields:
      seller_id           (required)
      title               (required)
      description         (required)
      major_category      (required, one of SELLER_MAJOR_CATEGORY_IDS)
      subcategory         (required)
      item_type           (optional — for categories with 3-level nesting)
      wedding_dress_type  (required when major_category == wedding_dress)
      color               (optional)
      fabric              (optional, wedding_dress)
      embroidery_type     (optional, wedding_dress)
      size                (optional, wedding_dress)
      material            (optional, furniture/kitchen)
      brand               (optional, electronics/kitchen)
      condition           (optional, default "new")
      city                (optional)
      price               (required)
      discount_price      (optional — direct price after discount)
      discount_pct        (optional — auto-calculates discount_price)
      stock_quantity      (optional, default 1)
      images              (1–5 image files)
    """
    # ── Validate required text fields ──────────────────────────────────────
    seller_id      = (request.form.get("seller_id")      or "").strip()
    title          = (request.form.get("title")          or "").strip()
    description    = (request.form.get("description")    or "").strip()
    major_category = (request.form.get("major_category") or "").strip()
    subcategory    = (request.form.get("subcategory")    or "").strip()
    item_type      = (request.form.get("item_type")      or "").strip()

    # Marketplace type ("new" or "thrift"). Defaults to "new".
    # Also accepts the legacy `is_thrift` boolean form field for backward
    # compatibility with older frontend uploads.
    marketplace_type = (request.form.get("marketplace_type") or "").strip().lower()
    is_thrift_raw = (request.form.get("is_thrift") or "").strip().lower()
    is_thrift = is_thrift_raw in ("true", "1", "yes", "on")
    if not marketplace_type:
        marketplace_type = "thrift" if is_thrift else "new"
    if marketplace_type not in ("new", "thrift"):
        marketplace_type = "new"

    # Original (pre-discount) price — used for thrift "was/now" display.
    original_price_raw = request.form.get("original_price")

    if not seller_id:
        return jsonify({"success": False, "error": "seller_id is required"}), 400
    if not title:
        return jsonify({"success": False, "error": "title is required"}), 400
    if not description:
        return jsonify({"success": False, "error": "description is required"}), 400
    # Validate against live DB categories (admin may have added new ones)
    try:
        from mongo_seller import _get_db as _mg
        _valid_cats = [c["category_id"] for c in _mg()["admincategories"].find(
            {"is_active": {"$ne": False}}, {"category_id": 1, "_id": 0})]
        if not _valid_cats:
            _valid_cats = list(SELLER_MAJOR_CATEGORY_IDS)
    except Exception:
        _valid_cats = list(SELLER_MAJOR_CATEGORY_IDS)  # static fallback
    if not major_category or major_category not in _valid_cats:
        return jsonify({
            "success": False,
            "error": f"major_category must be one of: {_valid_cats}",
        }), 400
    if not subcategory:
        return jsonify({"success": False, "error": "subcategory is required"}), 400

    # Validate seller exists
    seller_doc = get_seller(seller_id)
    if not seller_doc:
        return jsonify({"success": False, "error": "Seller not found"}), 404

    try:
        price = float(request.form.get("price", 0))
    except ValueError:
        return jsonify({"success": False, "error": "price must be a number"}), 400

    discount_price_raw = request.form.get("discount_price")
    try:
        discount_price = float(discount_price_raw) if discount_price_raw else None
    except ValueError:
        discount_price = None

    discount_pct_raw = request.form.get("discount_pct")
    try:
        discount_pct = float(discount_pct_raw) if discount_pct_raw else None
    except ValueError:
        discount_pct = None

    try:
        stock_quantity = int(request.form.get("stock_quantity", 1))
    except ValueError:
        stock_quantity = 1
    # Thrift items are always quantity=1 (single physical item)
    if marketplace_type == "thrift":
        stock_quantity = 1

    # ── Validate image files ───────────────────────────────────────────────
    image_files = request.files.getlist("images")
    if not image_files or image_files[0].filename == "":
        return jsonify({"success": False, "error": "At least one image is required"}), 400
    if len(image_files) > 5:
        return jsonify({"success": False, "error": "Maximum 5 images allowed"}), 400
    for f in image_files:
        if f.content_type not in _ALLOWED_TYPES:
            return jsonify({
                "success": False,
                "error": f"Unsupported type {f.content_type!r}. Use JPG/PNG/WebP.",
            }), 400

    # Read and validate every image BEFORE anything is stored: real content
    # (not the declared type) and size. Nothing is created if one is invalid.
    image_payloads = []
    for idx, f in enumerate(image_files):
        data = f.read()
        if len(data) > MAX_UPLOAD_SIZE_MB * 1024 * 1024:
            return jsonify({"success": False, "code": "FILE_TOO_LARGE",
                            "error": f"Image {idx + 1} is larger than {MAX_UPLOAD_SIZE_MB} MB."}), 413
        try:
            validate_image_bytes(data)
        except ValueError as exc:
            return jsonify({"success": False, "code": "INVALID_IMAGE",
                            "error": f"Image {idx + 1}: {exc}"}), 400
        image_payloads.append((f.filename or f"image_{idx}.jpg", data))

    try:
        ensure_storage_available()
    except StorageError as exc:
        return jsonify({"success": False, "code": exc.code, "error": str(exc)}), exc.status

    # ── Create product shell ───────────────────────────────────────────────
    product = create_product(
        seller_id=seller_id,
        seller_name=seller_doc.get("name", ""),
        title=title,
        description=description,
        major_category=major_category,
        subcategory=subcategory,
        item_type=item_type,
        wedding_dress_type=request.form.get("wedding_dress_type", ""),
        color=request.form.get("color", ""),
        fabric=request.form.get("fabric", ""),
        embroidery_type=request.form.get("embroidery_type", ""),
        size=request.form.get("size", ""),
        material=request.form.get("material", ""),
        brand=request.form.get("brand", ""),
        condition=request.form.get("condition", "new"),
        marketplace_type=marketplace_type,
        original_price=float(original_price_raw) if original_price_raw else None,
        is_final_sale=(marketplace_type == "thrift"),
        city=request.form.get("city", seller_doc.get("city", "")),
        price=price,
        discount_price=discount_price,
        discount_pct=discount_pct,
        stock_quantity=stock_quantity,
    )
    product_id = product["product_id"]

    # ── Save images + extract embeddings (wedding_dress only) ──────────────
    image_records    = []
    image_embeddings = []
    needs_embedding  = (major_category == "wedding_dress") and _HAS_TORCH

    # Use item_type as the storage folder for wedding_dress (backward compat),
    # otherwise use major_category/subcategory path
    storage_category = item_type if (needs_embedding and item_type) else f"{major_category}"

    try:
        model = _get_model() if needs_embedding else None

        for idx, (original_name, image_bytes) in enumerate(image_payloads):
            rec = generate_image_record(
                original_name=original_name,
                category=storage_category,
                product_id=product_id,
                is_primary=(idx == 0),
            )
            save_image_bytes(rec, image_bytes)
            image_records.append(rec)

            if needs_embedding and model:
                emb = _extract_embedding(rec["abs_path"], model)
                if emb:
                    image_embeddings.append({
                        "image_id":  rec["image_id"],
                        "embedding": emb,
                    })

        # Generate description metadata + TF-IDF
        primary_path = image_records[0]["abs_path"] if image_records else None
        cat_label = f"{major_category} {subcategory}".replace("_", " ").title()
        if needs_embedding and primary_path:
            desc_data = generate_description(primary_path, storage_category, cat_label)
        else:
            desc_data = {
                "description":       description,
                "keywords":          [],
                "color_info":        {},
                "embroidery_density": "medium",
            }
        desc_data["description"] = description  # always use seller's own text

        tfidf_vec = description_to_tfidf_dict(description)

        # Non-dress products go to "available" immediately (no embedding needed)
        update_product_embeddings(
            product_id, [persisted_record(r) for r in image_records], image_embeddings, tfidf_vec, desc_data
        )

        # Thrift listings go live immediately (no admin approval gate)
        if marketplace_type == "thrift":
            from mongo_seller import update_product as _update_product
            _update_product(product_id, {
                "availability_status": "available",
                "admin_approval_status": "approved",
                "thrift_approval_status": "approved",
            })

        try:
            from price_stats import rebuild_price_stats
            # Thrift prices are excluded inside rebuild_price_stats
            rebuild_price_stats()
        except Exception:
            pass

        try:
            from embedding_index import invalidate_cache
            invalidate_cache()
        except Exception:
            pass

    except Exception as exc:
        # Roll back everything this request created: stored files and the
        # product record itself (no image-less products left behind).
        for rec in image_records:
            delete_image_file(rec)
        try:
            delete_product(product_id)
        except Exception:
            pass
        if isinstance(exc, StorageError):
            return jsonify({"success": False, "code": exc.code, "error": str(exc)}), exc.status
        return jsonify({"success": False, "error": str(exc)}), 500

    return jsonify({
        "success":              True,
        "product_id":           product_id,
        "major_category":       major_category,
        "images_saved":         len(image_records),
        "embeddings_extracted": len(image_embeddings),
        "status":               "available",
    }), 201


# ── Product CRUD ───────────────────────────────────────────────────────────

@seller_bp.route("/products", methods=["GET"])
def list_seller_products():
    """GET /seller/products?seller_id=&major_category=&status=&page=&limit="""
    seller_id      = request.args.get("seller_id") or None
    major_category = request.args.get("major_category") or None
    category       = request.args.get("category") or None  # legacy fallback
    status         = request.args.get("status") or None
    try:
        page  = int(request.args.get("page",  1))
        limit = int(request.args.get("limit", 20))
    except ValueError:
        page, limit = 1, 20

    # Support both `major_category` and legacy `category` param
    cat_filter = major_category or category
    result = list_products(seller_id, cat_filter, status, page, limit)
    return jsonify({"success": True, **result})


@seller_bp.route("/products/public", methods=["GET"])
def marketplace_products():
    """
    GET /seller/products/public — Buyer marketplace: all available products with filters.
    Query params: major_category, subcategory, min_price, max_price, color, condition, city,
                  sort_by (newest|price_asc|price_desc), page, limit
    """
    major_category = request.args.get("major_category") or None
    subcategory    = request.args.get("subcategory")    or None
    color          = request.args.get("color")          or None
    condition      = request.args.get("condition")      or None
    marketplace_type = request.args.get("marketplace_type") or None
    city           = request.args.get("city")           or None
    sort_by        = request.args.get("sort_by", "newest")
    try:
        min_price = float(request.args["min_price"]) if request.args.get("min_price") else None
        max_price = float(request.args["max_price"]) if request.args.get("max_price") else None
        page      = int(request.args.get("page",  1))
        limit     = int(request.args.get("limit", 20))
    except ValueError:
        min_price = max_price = None
        page, limit = 1, 20

    result = get_public_products(
        major_category=major_category,
        subcategory=subcategory,
        min_price=min_price,
        max_price=max_price,
        color=color,
        condition=condition,
        marketplace_type=marketplace_type,
        city=city,
        sort_by=sort_by,
        page=page,
        limit=limit,
    )
    return jsonify({"success": True, **result})


@seller_bp.route("/product/<product_id>", methods=["GET"])
def get_seller_product(product_id):
    doc = get_product(product_id)
    if not doc:
        return jsonify({"success": False, "error": "Product not found"}), 404
    doc.pop("image_embeddings", None)
    _iso_doc(doc)
    return jsonify({"success": True, "product": doc})


@seller_bp.route("/product/<product_id>", methods=["PUT"])
def update_seller_product(product_id):
    data    = request.get_json(silent=True) or {}
    updated = update_product(product_id, data)
    if not updated:
        return jsonify({"success": False, "error": "Product not found"}), 404
    updated.pop("image_embeddings", None)
    _iso_doc(updated)
    return jsonify({"success": True, "product": updated})


@seller_bp.route("/product/<product_id>", methods=["DELETE"])
def delete_seller_product(product_id):
    doc = delete_product(product_id)
    if not doc:
        return jsonify({"success": False, "error": "Product not found"}), 404

    deleted_files = 0
    for rec in doc.get("images", []):
        if delete_image_file(rec):
            deleted_files += 1

    from embedding_index import invalidate_cache
    invalidate_cache()

    return jsonify({
        "success":       True,
        "product_id":    product_id,
        "files_deleted": deleted_files,
    })


# ── TF-IDF Text Search ─────────────────────────────────────────────────────

@seller_bp.route("/search", methods=["GET"])
def search_products():
    """
    GET /seller/search?q=<text>&major_category=<cat>&marketplace_type=<new|thrift>&limit=<n>
    TF-IDF cosine similarity search against product descriptions.
    Threshold: 0.2 | Min query length: 3 chars

    marketplace_type:
      - "new"    → retail products only (also includes legacy products missing the field)
      - "thrift" → thrift products only
      - omitted  → both retail + thrift (unified search)
    """
    q = (request.args.get("q") or "").strip()
    major_category = request.args.get("major_category") or None
    marketplace_type = request.args.get("marketplace_type") or None
    try:
        limit = min(int(request.args.get("limit", 10)), 20)
    except ValueError:
        limit = 10

    return _run_tfidf_search(q, major_category, marketplace_type, limit)


@seller_bp.route("/search/thrift", methods=["GET"])
def search_thrift_products():
    """
    GET /seller/search/thrift?q=<text>&major_category=<cat>&limit=<n>
    Convenience wrapper around /seller/search that forces marketplace_type="thrift".
    Useful for the thrift storefront search bar — guarantees only thrift items
    are returned without the caller having to pass marketplace_type=thrift.
    """
    q = (request.args.get("q") or "").strip()
    major_category = request.args.get("major_category") or None
    try:
        limit = min(int(request.args.get("limit", 10)), 20)
    except ValueError:
        limit = 10
    return _run_tfidf_search(q, major_category, "thrift", limit)


def _run_tfidf_search(q: str, major_category: str | None,
                      marketplace_type: str | None, limit: int):
    """Core TF-IDF + text fallback search shared by /search and /search/thrift."""
    q = (q or "").strip()
    if len(q) < 2:
        return jsonify({
            "success": False,
            "error": "Query must be at least 2 characters",
            "products": [],
        }), 400

    from tfidf_engine import description_to_tfidf_dict, tfidf_cosine_similarity, load_vectorizer
    from pymongo import MongoClient
    from config import MONGO_URI, MONGO_DB, PRODUCTS_COLLECTION

    query_vec = description_to_tfidf_dict(q) if load_vectorizer() is not None else {}
    q_lower = q.lower()
    # Short single-word queries rarely clear a high cosine bar — keep this low
    # and rely on title/description text matches as a fallback.
    TFIDF_MIN_SCORE = 0.08

    try:
        client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=5000)
        db = client[MONGO_DB]
        mongo_filter = {"availability_status": "available"}
        if major_category:
            mongo_filter["major_category"] = major_category
        if marketplace_type:
            if marketplace_type == "new":
                mongo_filter["$or"] = [
                    {"marketplace_type": "new"},
                    {"marketplace_type": {"$exists": False}},
                ]
            else:
                mongo_filter["marketplace_type"] = marketplace_type

        projection = {
            "image_embeddings": 0,  # skip large embedding arrays
        }
        candidates = list(db[PRODUCTS_COLLECTION].find(mongo_filter, projection))
        client.close()
    except Exception as exc:
        return jsonify({"success": False, "error": str(exc), "products": []}), 500

    results = []
    for prod in candidates:
        prod_vec = prod.pop("tfidf_vector", {}) or {}
        score = tfidf_cosine_similarity(query_vec, prod_vec) if (query_vec and prod_vec) else 0.0

        haystack = " ".join([
            str(prod.get("title") or ""),
            str(prod.get("description") or ""),
            str(prod.get("category") or ""),
            str(prod.get("major_category") or ""),
            str(prod.get("subcategory") or ""),
            str(prod.get("item_type") or ""),
            str(prod.get("brand") or ""),
            str(prod.get("color") or ""),
            str(prod.get("fabric") or ""),
        ]).lower()

        if q_lower in haystack:
            # Prefer exact phrase hits; keep TF-IDF if it scored higher
            score = max(score, 0.55)
        else:
            # Token fallback (e.g. "bridal lehenga" vs title words)
            tokens = [t for t in q_lower.replace("-", " ").split() if len(t) >= 2]
            if tokens:
                hits = sum(1 for t in tokens if t in haystack)
                if hits:
                    score = max(score, 0.25 * (hits / len(tokens)))

        if score >= TFIDF_MIN_SCORE:
            _iso_doc(prod)
            prod["_id"] = str(prod.get("_id", ""))
            results.append({**prod, "similarity_score": round(score, 4)})

    results.sort(key=lambda x: x["similarity_score"], reverse=True)
    results = results[:limit]

    return jsonify({"success": True, "products": results, "total": len(results), "query": q})


# ── Helpers ────────────────────────────────────────────────────────────────

_model_cache = {"model": None}


def _get_model():
    if not _HAS_TORCH:
        return None
    if _model_cache["model"] is None:
        from model import load_model_for_inference
        _model_cache["model"] = load_model_for_inference(MODEL_DIR, BACKBONE)
    return _model_cache["model"]


def _extract_embedding(image_path: str, model) -> list[float] | None:
    try:
        image  = Image.open(image_path).convert("RGB")
        tensor = _TRANSFORM(image).unsqueeze(0)
        model.eval()
        with torch.no_grad():
            emb = model.get_backbone_features(tensor)
        return emb.cpu().numpy().flatten().tolist()
    except Exception as exc:
        print(f"[SellerRoutes] Embedding failed for {image_path}: {exc}")
        return None


# ── Admin helper endpoints ─────────────────────────────────────────────────────

@seller_bp.route("/all", methods=["GET"])
def get_all_sellers():
    """Admin: all sellers with product counts and level."""
    from mongo_seller import _get_db, SELLERS_COLLECTION, PRODUCTS_COLLECTION
    db = _get_db()
    if db is None:
        return jsonify({"success": False, "sellers": []}), 503
    sellers = list(db[SELLERS_COLLECTION].find({}, {"password_hash": 0, "auth": 0}))
    for s in sellers:
        s["_id"] = str(s["_id"])
        s["product_count"] = db[PRODUCTS_COLLECTION].count_documents({"seller_id": s.get("seller_id")})
        orders = s.get("completed_orders", 0)
        s["level"] = 3 if orders > 50 else (2 if orders >= 10 else 1)
        _iso_doc_inline(s)
    return jsonify({"success": True, "sellers": sellers})


@seller_bp.route("/stats", methods=["GET"])
def get_stats():
    """Admin: financial stats — counts and category breakdown."""
    from mongo_seller import _get_db, SELLERS_COLLECTION, PRODUCTS_COLLECTION
    db = _get_db()
    if db is None:
        return jsonify({"success": False}), 503
    seller_count  = db[SELLERS_COLLECTION].count_documents({})
    product_count = db[PRODUCTS_COLLECTION].count_documents({"availability_status": "available"})
    pipeline = [
        {"$match": {"availability_status": "available"}},
        {"$group": {"_id": "$major_category", "count": {"$sum": 1}, "total_price": {"$sum": "$price"}}},
    ]
    cat_stats = list(db[PRODUCTS_COLLECTION].aggregate(pipeline))
    for c in cat_stats:
        c["category"] = c.pop("_id")
    revenue = sum(c.get("total_price", 0) for c in cat_stats)
    return jsonify({
        "success": True,
        "seller_count": seller_count,
        "product_count": product_count,
        "category_stats": cat_stats,
        "revenue_simulated": revenue,
    })


def _iso_doc_inline(doc: dict):
    for key in ("created_at", "updated_at"):
        val = doc.get(key)
        if val and hasattr(val, "isoformat"):
            doc[key] = val.isoformat()


def _iso_doc(doc: dict):
    for key in ("created_at", "updated_at"):
        val = doc.get(key)
        if val and hasattr(val, "isoformat"):
            doc[key] = val.isoformat()
    for img in doc.get("images", []):
        val = img.get("uploaded_at")
        if val and hasattr(val, "isoformat"):
            img["uploaded_at"] = val.isoformat()
