/**
 * Order Processing / Delivery / Completion module.
 *
 * Mounted at /api/orders in server.js.
 *
 * Implements BNPL&Delivery.md Module 2 Steps 1-11 (admin-in-loop on every
 * status transition):
 *
 *   Step 1  : Seller receives new-order notification (auto-fired on order create)
 *   Step 2  : Seller fetches customer location + calculates shipping
 *   Step 3  : Seller prepares + marks shipped (tracking #, courier)
 *   Step 4  : Buyer receives shipping notification (auto-fired on shipped)
 *   Step 5  : Seller marks delivered
 *   Step 6  : Buyer confirms receipt (RECEIVED | NOT_RECEIVED | PROBLEM)
 *   Step 7  : Real-time chat — handled by /api/disputes (Socket.io optional)
 *   Step 8  : Admin reviews dispute + makes decision — /api/disputes/:id/admin-decision
 *   Step 9  : Cancellation — fired by admin decision = CANCELLED
 *   Step 10 : Admin releases payment to seller — /api/admin/orders/:id/release-payment
 *   Step 11 : Order completion confirmation — fired automatically on payment release
 *
 * Endpoints:
 *   POST /                                create order from cart (buyer)
 *   GET  /?buyer_id=                      list buyer's orders
 *   GET  /?seller_id=                     list seller's packages (with order info)
 *   GET  /:order_id                       order detail with packages + timeline
 *   GET  /:order_id/packages              packages for an order
 *   POST /packages/:package_id/location   seller fetches customer location (Step 2)
 *   POST /packages/:package_id/shipping   seller confirms shipping method + tracking (Step 3)
 *   POST /packages/:package_id/preparing  seller marks "preparing" (Step 3 sub-step)
 *   POST /packages/:package_id/delivered  seller marks delivered (Step 5)
 *   POST /:order_id/buyer-confirm         buyer confirms receipt (Step 6)
 *   POST /:order_id/review                buyer submits review (Step 6 Option A)
 */
const express = require("express");
const router = express.Router();

const Buyer = require("../models/Buyer");
const Order = require("../models/Order");
const Package = require("../models/Package");
const Dispute = require("../models/Dispute");
const DisputeMessage = require("../models/DisputeMessage");
const Review = require("../models/Review");
const Notification = require("../models/Notification");
const AdminWallet = require("../models/AdminWallet");

const { requireBuyer, requireSeller, authenticate } = require("../lib/auth");
const { forbid, sameOrAbsent } = require("../lib/authorize");

/** Buyers must never receive the seller-side order link credential. */
function hideSellerViewToken(order) {
  if (!order) return order;
  const { seller_view_token, ...rest } = order; // eslint-disable-line no-unused-vars
  return rest;
}
const {
  generateOrderId,
  generatePackageId,
  generateDisputeId,
  generateReviewId,
  calculateShipping,
  computeSellerPayout,
  validatePhone,
  computeBankProcessingFee,
  validateTrackingNumber,
  formatTrackingNumber,
  generateNotificationId,
} = require("../lib/helpers");
const DowryEstimation = require("../models/DowryEstimation");
const { pushNotification, notifyBuyerAndAdmin, notifySellerAndAdmin, notifyAll } = require("../lib/notify");
const { publicUrl, makeDisputeUploadMiddleware } = require("../lib/storage");
const { presentDispute } = require("../lib/privateFiles");
const { attachReviewVoices } = require("../lib/reviewVoice");
const { normalizeAgent } = require("../lib/toneVoiceClient");
const {
  deductStockForOrderItems,
  restoreStockForOrderItems,
  findProduct,
  isOrderable,
} = require("../lib/inventory");

const { resolveDelivery } = require("../lib/shipping");

const BnplApplication = require("../models/BnplApplication");

const {
  newCheckoutSession,
  makeSellerToken,
  groupItemsBySeller,
  createPackagesForOrder,
} = require("../lib/checkoutSession");

const disputeUpload = makeDisputeUploadMiddleware();

// ---------- Step 1: create order from cart ----------
router.post("/", requireBuyer, async (req, res) => {
  try {
    const {
      items,
      shipping_address,
      payment_method, // "COD" | "BNPL"
      bnpl_application_id,
    } = req.body || {};

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: "items array is required" });
    }
    if (!shipping_address || !shipping_address.line1 || !shipping_address.city) {
      return res.status(400).json({ success: false, error: "shipping_address.line1 and .city are required" });
    }
    if (!["COD", "BNPL"].includes(payment_method)) {
      return res.status(400).json({ success: false, error: "payment_method must be COD or BNPL" });
    }

    const buyer = await Buyer.findOne({ buyer_id: req.user.id }).lean();
    if (!buyer) return res.status(404).json({ success: false, error: "Buyer not found" });

    // Phone validation
    const shippingPhone = shipping_address.phone || buyer.phone || "";
    if (!validatePhone(shippingPhone.replace(/\D/g, ""))) {
      return res.status(400).json({ success: false, error: "Phone number must be 11 digits starting with 03" });
    }

    // ── Delivery: the buyer picks the METHOD, the server sets the PRICE ─────
    // SECURITY (Phase 2I): a client-sent shipping_cost is ignored; the cost comes
    // from lib/shipping.js (same table the checkout page displays).
    const delivery = resolveDelivery(req.body.delivery_method);
    if (!delivery) {
      return res.status(400).json({ success: false, error: "delivery_method must be standard or express" });
    }
    const delivery_method = delivery.method;
    const buyer_shipping_cost = delivery.cost;

    // A BNPL application may only be linked to an order by the buyer who owns it.
    if (bnpl_application_id !== undefined && bnpl_application_id !== null && bnpl_application_id !== "") {
      const ownApp = typeof bnpl_application_id === "string" &&
        await BnplApplication.exists({ application_no: bnpl_application_id, buyer_id: req.user.id });
      if (!ownApp || payment_method !== "BNPL") {
        return res.status(400).json({ success: false, error: "Invalid BNPL application reference" });
      }
    }

    // Validate items + compute subtotal.
    // SECURITY: seller_id, price, discount, title and image come from the product record
    // in MongoDB — never from the client (prevents attributing orders to another
    // seller or price tampering). Only products the marketplace itself lists
    // (availability_status "available", not awaiting/failed admin approval) from an
    // existing, enabled seller can be ordered.
    let subtotal = 0;
    const orderItems = [];
    for (const it of items) {
      const productId = typeof it?.product_id === "string" ? it.product_id : "";
      const found = productId ? await findProduct(productId) : null;
      if (!found || !found.doc?.seller_id || !(await isOrderable(found.doc))) {
        return res.status(400).json({ success: false, error: `Product not available: ${productId || "(missing id)"}` });
      }
      const p = found.doc;
      const listPrice = Number(p.price) || 0;
      const dbDiscount = Number(p.discount_price);
      const discount_price = Number.isFinite(dbDiscount) && dbDiscount > 0 && dbDiscount < listPrice ? dbDiscount : null;
      const price = discount_price ?? listPrice;
      const qty = Math.max(1, parseInt(it.qty, 10) || 1);
      const sub = price * qty;
      subtotal += sub;
      orderItems.push({
        product_id: p.product_id || productId,
        seller_id: p.seller_id,
        title: p.title || p.name || "",
        major_category: p.major_category || "",
        subcategory: p.subcategory || "",
        item_type: p.item_type || "",
        image_url: p.primary_image_url || p.image_url || (Array.isArray(p.images) && (p.images[0]?.url || p.images[0]?.image_url)) || "",
        price,
        discount_price,
        qty,
        subtotal: sub,
      });
    }

    const bySeller = groupItemsBySeller(orderItems);
    const multiSeller = bySeller.size > 1;
    const { sessionId, color } = multiSeller ? newCheckoutSession() : { sessionId: "", color: "" };
    const initialStatus = payment_method === "BNPL" ? "PENDING_BNPL_APPROVAL" : "CONFIRMED";
    const bank_processing_fee = payment_method === "BNPL" ? computeBankProcessingFee(subtotal, 0.02) : 0;

// ── Seller view token (hashed, for /orders/ORD-XXXX?t=<token>) ────
// Lets the seller open an order-detail URL that a buyer cannot guess.
// 96 bits from the OS CSPRNG (24 hex chars, same format as before).
const crypto = require("crypto");
const seller_view_token = crypto.randomBytes(12).toString("hex");

const shippingAddress = {
  line1: shipping_address.line1 || "",
  city: shipping_address.city || "",
  province: shipping_address.province || "",
  house_number: shipping_address.house_number || "",
  phone: shipping_address.phone || buyer.phone || "",
  notes: shipping_address.notes || "",
};

    // Deduct inventory at sale time (before order rows are written)
    try {
      await deductStockForOrderItems(orderItems);
    } catch (stockErr) {
      return res.status(409).json({ success: false, error: stockErr.message });
    }

    // Dowry budget deduct (once for full cart)
    try {
      const estimation = await DowryEstimation.findOne({ user_id: req.user.id }).sort({ created_at: -1 });
      if (estimation && estimation.category_budgets) {
        for (const item of orderItems) {
          const cat = item.major_category || item.subcategory || "";
          if (cat && estimation.category_budgets[cat]) {
            estimation.category_budgets[cat].spent = (estimation.category_budgets[cat].spent || 0) + item.subtotal;
            estimation.category_budgets[cat].remaining = estimation.category_budgets[cat].estimated - estimation.category_budgets[cat].spent;
          }
        }
        await estimation.save();
      }
    } catch (deductErr) {
      console.warn("[orders] Dowry budget deduction failed:", deductErr.message);
    }

    const createdOrders = [];
    const allPackages = [];

    try {
      if (payment_method === "COD" && multiSeller) {
        // COD multi-seller: separate Order ID per seller from checkout
        let sellerIdx = 0;
        for (const [sellerId, sellerItems] of bySeller.entries()) {
          sellerIdx += 1;
          const sellerSub = sellerItems.reduce((n, i) => n + i.subtotal, 0);
          const shipShare = Math.round(buyer_shipping_cost * (sellerSub / subtotal));
          const orderId = generateOrderId();
          const order = await Order.create({
            order_id: orderId,
            buyer_id: req.user.id,
            buyer_name: buyer.name,
            buyer_email: buyer.email,
            buyer_phone: buyer.phone,
            items: sellerItems,
            items_count: sellerItems.reduce((n, i) => n + i.qty, 0),
            subtotal: sellerSub,
            shipping_total: shipShare,
            total_amount: sellerSub + shipShare,
            bank_processing_fee: 0,
            delivery_method,
            seller_view_token: makeSellerToken(orderId, req.user.id),
            shipping_address: shippingAddress,
            payment_method: "COD",
            payment_status: "UNPAID",
            status: "CONFIRMED",
            primary_seller_id: sellerId,
            checkout_session_id: sessionId,
            checkout_group_color: color,
            timeline: [{
              status: "CONFIRMED",
              at: new Date(),
              by: "buyer",
              by_id: req.user.id,
              note: `COD sub-order ${sellerIdx}/${bySeller.size} from checkout session ${sessionId}.`,
            }],
          });
          const pkgs = await createPackagesForOrder(order, { notify: true });
          createdOrders.push(order);
          allPackages.push(...pkgs);
        }
      } else {
        // Single-seller OR BNPL (combined until approval, then split)
        const orderId = generateOrderId();
        const totalWithFeeAndShipping = subtotal + bank_processing_fee + buyer_shipping_cost;
        const order = await Order.create({
          order_id: orderId,
          buyer_id: req.user.id,
          buyer_name: buyer.name,
          buyer_email: buyer.email,
          buyer_phone: buyer.phone,
          items: orderItems,
          items_count: orderItems.reduce((n, i) => n + i.qty, 0),
          subtotal,
          shipping_total: buyer_shipping_cost,
          total_amount: totalWithFeeAndShipping,
          bank_processing_fee,
          delivery_method,
          seller_view_token: makeSellerToken(orderId, req.user.id),
          shipping_address: shippingAddress,
          payment_method,
          payment_status: payment_method === "BNPL" ? "PENDING" : "UNPAID",
          status: initialStatus,
          bnpl_application_id: bnpl_application_id || "",
          primary_seller_id: orderItems[0].seller_id,
          checkout_session_id: sessionId,
          checkout_group_color: color,
          timeline: [{
            status: initialStatus,
            at: new Date(),
            by: "buyer",
            by_id: req.user.id,
            note: `Order placed by buyer (${payment_method}). ${orderItems.length} item line(s)${multiSeller ? ` from ${bySeller.size} sellers` : ""}.`,
          }],
        });
        createdOrders.push(order);

        if (payment_method === "COD") {
          const pkgs = await createPackagesForOrder(order, { notify: true });
          allPackages.push(...pkgs);
        } else {
          await Notification.create([{
            notification_id: generateNotificationId(),
            user_id: "admin",
            user_role: "admin",
            title: "BNPL Order Awaiting Approval",
            message: `Order ${orderId} is pending banker approval${multiSeller ? " (multi-seller — will split after approval)" : ""}.`,
            type: "order",
            ref_id: orderId,
          }]).catch(() => {});
        }
      }
    } catch (createErr) {
      await restoreStockForOrderItems(orderItems).catch(() => {});
      throw createErr;
    }

    try {
      await Buyer.updateOne(
        { buyer_id: req.user.id },
        { $inc: { total_orders: createdOrders.length } }
      );
    } catch (incErr) {
      console.warn("[orders] Buyer total_orders increment failed:", incErr.message);
    }

    const primary = createdOrders[0];
    return res.status(201).json({
      success: true,
      message: multiSeller && payment_method === "COD"
        ? `Checkout created ${createdOrders.length} seller orders (session ${sessionId}).`
        : `Order ${primary.order_id} created${allPackages.length ? ` with ${allPackages.length} package(s)` : " (awaiting BNPL approval)"}.`,
      // Only buyers reach this route: never return the seller-side link credential.
      order: hideSellerViewToken(primary.toObject()),
      orders: createdOrders.map((o) => hideSellerViewToken(o.toObject())),
      checkout_session_id: sessionId || null,
      checkout_group_color: color || null,
      packages: allPackages.map((p) => ({
        package_id: p.package_id,
        seller_id: p.seller_id,
        subtotal: p.subtotal,
        status: p.status,
        order_id: p.order_id,
      })),
    });
  } catch (err) {
    console.error("[orders] create error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ---------- authorization helpers ----------
/**
 * Load an order and allow: its buyer, a seller with a package in it, or an admin.
 * Identity comes only from the verified JWT (req.user).
 */
async function requireOrderParticipant(req, res, next) {
  try {
    const order = await Order.findOne({ order_id: req.params.order_id }).lean();
    if (!order) return res.status(404).json({ success: false, error: "Order not found" });
    const { role, id } = req.user;
    const allowed =
      role === "admin" ||
      (role === "buyer" && order.buyer_id === id) ||
      (role === "seller" && Boolean(await Package.exists({ order_id: order.order_id, seller_id: id })));
    if (!allowed) return forbid(res);
    req.order = order;
    next();
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

// ---------- list orders (buyer or seller) ----------
// buyer_id / seller_id query params must match the caller (admins may pass any).
router.get("/", authenticate, async (req, res) => {
  try {
    const { role, id } = req.user;
    let { buyer_id, seller_id } = req.query;
    if (role === "buyer") {
      if (seller_id || !sameOrAbsent(buyer_id, id)) return forbid(res);
      buyer_id = id;
    } else if (role === "seller") {
      if (buyer_id || !sameOrAbsent(seller_id, id)) return forbid(res);
      seller_id = id;
    }

    if (buyer_id) {
      const page  = parseInt(req.query.page, 10) || 1;
      const limit = parseInt(req.query.limit, 10) || 10;
      const skip  = (page - 1) * limit;

      const buyerFilter = { buyer_id, superseded: { $ne: true } };
      const [orders, total_count] = await Promise.all([
        Order.find(buyerFilter).sort({ created_at: -1 }).skip(skip).limit(limit).lean(),
        Order.countDocuments(buyerFilter),
      ]);
      const has_more = skip + orders.length < total_count;
      return res.json({ success: true, orders: orders.map(hideSellerViewToken), total_count, page, has_more });
    }
    if (seller_id) {
      const packages = await Package.find({ seller_id }).sort({ created_at: -1 }).lean();
      const orderIds = [...new Set(packages.map(p => p.order_id))];
      const orders = await Order.find({ order_id: { $in: orderIds } }).lean();
      const orderMap = Object.fromEntries(orders.map(o => [o.order_id, o]));
      const enriched = packages.map(p => ({ ...p, order: orderMap[p.order_id] || null }));
      return res.json({ success: true, packages: enriched });
    }
    return res.status(400).json({ success: false, error: "Provide buyer_id or seller_id query param" });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ---------- single order ----------
router.get("/:order_id", authenticate, requireOrderParticipant, async (req, res) => {
  try {
    const order = req.order;

    const packages = await Package.find({ order_id: order.order_id }).lean();
    const disputes = await Dispute.find({ order_id: order.order_id }).lean();
    const reviews  = await Review.find({ order_id: order.order_id }).lean();

    // Build available_actions based on order state
    const available_actions = [];
    if (order.status === "DELIVERED" && !order.buyer_confirmed_receipt) {
      available_actions.push("confirm_reception");
    }
    if ((order.buyer_confirmed_receipt || order.status === "COMPLETED") && reviews.length === 0) {
      available_actions.push("review");
    }

    const { buildSlaSnapshot, SLA, DISPUTE_CATEGORIES } = require("../lib/disputeSla");
    const openDispute = (disputes || []).find((d) => !["RESOLVED", "CANCELLED"].includes(d.status));

    return res.json({
      success: true,
      // The seller view token is a seller-side link credential; buyers never need it.
      order: req.user.role === "buyer" ? hideSellerViewToken(order) : order,
      packages,
      disputes: disputes.map(presentDispute),
      available_actions,
      sla: buildSlaSnapshot(openDispute || {}, order),
      dispute_categories: DISPUTE_CATEGORIES.filter((c) => c.id !== "poor_quality" && c.id !== "not_received"),
      timers: {
        auto_complete_days: SLA.BUYER_AUTO_COMPLETE_DAYS,
        seller_response_hours: SLA.SELLER_RESPONSE_HOURS,
        admin_resolution_days: SLA.ADMIN_RESOLUTION_DAYS,
        appeal_days: SLA.APPEAL_WINDOW_DAYS,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ---------- packages for an order ----------
router.get("/:order_id/packages", authenticate, requireOrderParticipant, async (req, res) => {
  try {
    const packages = await Package.find({ order_id: req.params.order_id }).lean();
    return res.json({ success: true, packages });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ---------- Step 2: seller fetches customer location + computes shipping ----------
router.post("/packages/:package_id/location", requireSeller, async (req, res) => {
  try {
    const pkg = await Package.findOne({
      package_id: req.params.package_id,
      seller_id: req.user.id,
    });
    if (!pkg) return res.status(404).json({ success: false, error: "Package not found for this seller" });

    const order = await Order.findOne({ order_id: pkg.order_id }).lean();
    if (!order) return res.status(404).json({ success: false, error: "Parent order not found" });

    // Geocode placeholder: in production call Google Maps / OpenStreetMap.
    // For FYP we return the address + a deterministic distance based on city.
    const cityDistances = {
      Lahore: 5.0, Karachi: 12.5, Islamabad: 8.0, Rawalpindi: 7.8,
      Faisalabad: 6.2, Multan: 9.5, Peshawar: 11.0, Quetta: 14.5,
    };
    const distanceKm = cityDistances[order.shipping_address.city] || 5.0;

    const shippingOptions = ["standard", "express", "same_day"].map(m => {
      const calc = calculateShipping(distanceKm, m);
      return { method: m, cost: calc.total, eta_days: calc.eta_days };
    });

    return res.json({
      success: true,
      order_id: order.order_id,
      package_id: pkg.package_id,
      buyer_name: order.buyer_name,
      buyer_phone: order.buyer_phone,
      shipping_address: order.shipping_address,
      distance_km: distanceKm,
      shipping_options: shippingOptions,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ---------- Step 3 sub-step: seller marks "preparing" ----------
// Per Big-Task-Batch2 §Seller Orders to Fulfill #4: the real PKG-XXXX code
// is generated HERE, at the moment the seller clicks "Mark Preparing" —
// NOT at order creation (where we used a PEND- placeholder).
router.post("/packages/:package_id/preparing", requireSeller, async (req, res) => {
  try {
    const pkg = await Package.findOne({
      package_id: req.params.package_id,
      seller_id: req.user.id,
    });
    if (!pkg) return res.status(404).json({ success: false, error: "Package not found" });
    if (!["PENDING"].includes(pkg.status)) {
      return res.status(400).json({ success: false, error: `Package is in status ${pkg.status}, cannot mark PREPARING` });
    }

    // ── Generate the real PKG-XXXX code now ─────────────────────────
    // (replaces the PEND- placeholder written at order creation)
    const realPkgId = generatePackageId();
    const oldPkgId  = pkg.package_id;
    pkg.package_id  = realPkgId;
    pkg.status      = "PREPARING";
    await pkg.save();

    // Update any references in notifications / disputes that pointed at
    // the old placeholder ID — best-effort, non-blocking.
    try {
      await Notification.updateMany(
        { ref_id: oldPkgId },
        { $set: { ref_id: realPkgId } }
      );
    } catch {}

    await Order.updateOne(
      { order_id: pkg.order_id },
      {
        $set: { status: "PREPARING" },
        $push: {
          timeline: {
            status: "PREPARING",
            at: new Date(),
            by: "seller",
            by_id: req.user.id,
            note: `Seller started preparing package ${realPkgId}.`,
          },
        },
      }
    );

    await notifyBuyerAndAdmin({
      buyer_id: (await Order.findOne({ order_id: pkg.order_id }).lean()).buyer_id,
      title: "Order is Being Prepared",
      message: `Seller has started preparing your package ${realPkgId} for order ${pkg.order_id}.`,
      type: "package",
      ref_id: realPkgId,
    });

    return res.json({ success: true, message: "Package marked as PREPARING.", package: pkg });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ---------- Step 3: seller confirms shipping (tracking + courier + method) ----------
router.post("/packages/:package_id/shipping", requireSeller, async (req, res) => {
  try {
    const { shipping_method, courier_company, tracking_number, distance_km, seller_note } = req.body || {};
    // Use defaults if fields are missing so seller doesn't get blocked
    const safeMethod  = shipping_method  || "standard";
    const safeCourier = courier_company  || "TCS";
    // Validate tracking_number format, auto-format if needed
    let safeTracking = tracking_number || `TRK-${Date.now()}`;
    if (safeTracking && !/^TRK-\d+$/.test(safeTracking)) {
      if (!validateTrackingNumber(safeTracking)) {
        return res.status(400).json({ success: false, error: "Tracking number must match format XXXX-XXXX-XXXX (12 alphanumeric chars with dashes)" });
      }
      safeTracking = formatTrackingNumber(safeTracking);
    }


    const pkg = await Package.findOne({
      package_id: req.params.package_id,
      seller_id: req.user.id,
    });
    if (!pkg) return res.status(404).json({ success: false, error: "Package not found" });
    if (!["PENDING", "PREPARING"].includes(pkg.status)) {
      return res.status(400).json({ success: false, error: `Package is in status ${pkg.status}, cannot ship` });
    }

    const distance = Number(distance_km) || 5.0;
    const calc = calculateShipping(distance, safeMethod);

    pkg.status = "SHIPPED";
    pkg.shipping_method = safeMethod;
    pkg.shipping_cost = calc.total;        // actual cost charged by courier
    pkg.distance_km = distance;
    pkg.courier_company = safeCourier;
    pkg.tracking_number = safeTracking;
    pkg.shipped_at = new Date();
    await pkg.save();

    // ── Order total reconciliation ────────────────────────────────────
    // The buyer already paid `order.shipping_total` (locked at checkout).
    // We do NOT re-add shipping here — that would double-count it.
    // We only update the order status to SHIPPED and append the timeline
    // entry.  `order.total_amount` already = subtotal + shipping_total + bank_fee.
    const order = await Order.findOne({ order_id: pkg.order_id });
    if (order) {
      order.status = "SHIPPED";
      order.timeline.push({
        status: "SHIPPED",
        at: new Date(),
        by: "seller",
        by_id: req.user.id,
        note: `Package ${pkg.package_id} shipped via ${safeCourier} (tracking ${safeTracking}). Courier cost PKR ${calc.total} (${safeMethod}, ETA ${calc.eta_days}). Buyer pre-paid PKR ${order.shipping_total} shipping at checkout.`,
      });
      await order.save();
    }

    // Step 4: notify buyer + admin
    await notifyBuyerAndAdmin({
      buyer_id: order ? order.buyer_id : "",
      title: "Your Order Has Been Shipped!",
      message: `Order ${pkg.order_id} package ${pkg.package_id} shipped via ${safeCourier}. Tracking #: ${safeTracking}. ETA: ${calc.eta_days}.`,
      type: "delivery",
      ref_id: pkg.package_id,
    });

    return res.json({
      success: true,
      message: "Package marked as SHIPPED. Buyer notified.",
      package: pkg,
      shipping_cost: calc.total,
      eta_days: calc.eta_days,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ---------- Step 5: seller marks delivered ----------
router.post("/packages/:package_id/delivered", requireSeller, async (req, res) => {
  try {
    const { delivery_note, recipient_name } = req.body || {};

    const pkg = await Package.findOne({
      package_id: req.params.package_id,
      seller_id: req.user.id,
    });
    if (!pkg) return res.status(404).json({ success: false, error: "Package not found" });
    if (pkg.status !== "SHIPPED") {
      return res.status(400).json({ success: false, error: `Package is in status ${pkg.status}, must be SHIPPED before delivery` });
    }

    pkg.status = "DELIVERED";
    pkg.delivered_at = new Date();
    pkg.delivery_note = delivery_note || "";
    pkg.recipient_name = recipient_name || "";
    await pkg.save();

    const order = await Order.findOne({ order_id: pkg.order_id });
    if (order) {
      order.status = "DELIVERED";
      // ── Set delivery + 7-day buyer auto-complete deadline ──
      if (!order.delivered_at) order.delivered_at = new Date();
      if (!order.auto_complete_at) {
        const { autoCompleteDeadline } = require("../lib/disputeSla");
        order.auto_complete_at = autoCompleteDeadline(order.delivered_at);
      }
      order.timeline.push({
        status: "DELIVERED",
        at: new Date(),
        by: "seller",
        by_id: req.user.id,
        note: `Package ${pkg.package_id} delivered to ${recipient_name || "buyer"}. Note: ${delivery_note || "N/A"}. Buyer has 7 days to confirm or open a dispute.`,
      });
      await order.save();
    }

    // Notify buyer + admin — buyer now needs to confirm receipt (Step 6)
    await notifyBuyerAndAdmin({
      buyer_id: order ? order.buyer_id : "",
      title: "Order Delivered — Confirm within 7 days",
      message: `Your package ${pkg.package_id} for order ${pkg.order_id} has been delivered. Confirm reception or report a problem within 7 days (auto-completes otherwise).`,
      type: "delivery",
      ref_id: pkg.package_id,
    });

    return res.json({
      success: true,
      message: "Package marked as DELIVERED. Buyer has been asked to confirm receipt.",
      package: pkg,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ---------- Step 6: buyer confirms receipt (RECEIVED | NOT_RECEIVED | PROBLEM) ----------
router.post("/:order_id/buyer-confirm", requireBuyer, async (req, res) => {
  try {
    const { confirmation, problem_type, title, description } = req.body || {};
    if (!["RECEIVED", "NOT_RECEIVED", "PROBLEM"].includes(confirmation)) {
      return res.status(400).json({ success: false, error: "confirmation must be RECEIVED, NOT_RECEIVED, or PROBLEM" });
    }

    const order = await Order.findOne({ order_id: req.params.order_id, buyer_id: req.user.id });
    if (!order) return res.status(404).json({ success: false, error: "Order not found" });
    if (order.status === "DISPUTED") {
      return res.status(400).json({ success: false, error: "A dispute is already open for this order." });
    }
    if (order.status !== "DELIVERED") {
      return res.status(400).json({ success: false, error: `Order is in status ${order.status}, must be DELIVERED before buyer confirmation` });
    }

    if (order.buyer_confirmed_receipt) {
      return res.status(400).json({ success: false, error: "Already confirmed" });
    }

    const {
      sellerResponseDeadline,
      categoryRequiresBuyerEvidence,
      DISPUTE_CATEGORIES,
      SLA,
    } = require("../lib/disputeSla");

    if (confirmation === "RECEIVED") {
      order.buyer_confirmed_receipt = true;
      order.buyer_confirmed_at = new Date();
      order.status = "COMPLETED";

      if (order.payment_method === "COD") {
        order.payment_status = "RELEASED";
        // Credit 5% commission into AdminWallet
        const commission = Math.round((order.subtotal || 0) * 0.05);
        let wallet = await AdminWallet.findOne({ wallet_id: "admin_wallet_001" });
        if (!wallet) {
          wallet = await AdminWallet.create({ wallet_id: "admin_wallet_001", balance: 10_000_000 });
        }
        wallet.balance = (wallet.balance || 0) + commission;
        wallet.ledger.push({
          type: "CREDIT",
          amount: commission,
          description: `Platform commission (5%) for COD order ${order.order_id}`,
          ref_order_id: order.order_id,
          at: new Date(),
          by_admin_id: "system",
        });
        await wallet.save();
      } else {
        // BNPL: buyer confirmed — still awaiting admin fund release to seller
        order.payment_status = "PENDING";
      }

      order.timeline.push({
        status: "COMPLETED",
        at: new Date(),
        by: "buyer",
        by_id: req.user.id,
        note: "Buyer confirmed: Yes, I received it — Order Complete.",
      });
      await order.save();
      await Package.updateMany(
        { order_id: order.order_id, status: { $in: ["DELIVERED", "SHIPPED"] } },
        { $set: { status: "COMPLETED" } }
      );

      await notifySellerAndAdmin({
        seller_id: order.primary_seller_id,
        title: "Buyer Confirmed — Order Complete",
        message: `Buyer confirmed receipt of order ${order.order_id}. Order completed successfully.`,
        type: "order",
        ref_id: order.order_id,
      });

      return res.json({
        success: true,
        message: "Order complete. You may leave a review.",
        order_status: order.status,
        next: "POST /api/orders/:order_id/review",
      });
    }

    // If order was already resolved in seller's favor, dispute option is permanently closed
    if (order.seller_win_confirm_deadline) {
      return res.status(400).json({
        success: false,
        error: "This order was already resolved in the seller's favor. No new dispute can be opened.",
      });
    }

    // NOT_RECEIVED or PROBLEM → create dispute
    const disputeType = confirmation === "NOT_RECEIVED" ? "not_received" : (problem_type || "other");
    const allowedTypes = DISPUTE_CATEGORIES.map((c) => c.id);
    if (!allowedTypes.includes(disputeType)) {
      return res.status(400).json({ success: false, error: `problem_type must be one of: ${allowedTypes.join(", ")}` });
    }

    // Problem path requires category + at least one evidence file (multipart optional via evidence_count hint)
    if (confirmation === "PROBLEM") {
      if (!problem_type) {
        return res.status(400).json({ success: false, error: "Select a problem category." });
      }
      if (categoryRequiresBuyerEvidence(disputeType) && !req.body?.evidence_ok && !(req.files || []).length) {
        // Frontend should upload evidence after open; require title at minimum and flag evidence_required
      }
    }

    const now = new Date();
    const dispute = await Dispute.create({
      dispute_id: generateDisputeId(),
      order_id: order.order_id,
      package_id: "",
      buyer_id: req.user.id,
      seller_id: order.primary_seller_id,
      dispute_type: disputeType,
      title: title || (confirmation === "NOT_RECEIVED" ? "Order Not Received" : "Problem with Order"),
      description: description || "",
      evidence: [],
      status: "SELLER_RESPONSE_PENDING",
      opened_at: now,
      seller_response_deadline: sellerResponseDeadline(now),
    });

    await DisputeMessage.create({
      dispute_id: dispute.dispute_id,
      order_id: order.order_id,
      sender_id: "system",
      sender_role: "admin",
      sender_name: "System",
      is_system: true,
      message: `Dispute opened (${disputeType}). Seller has ${SLA.SELLER_RESPONSE_HOURS} hours to respond before admin review. Payment is ON HOLD.`,
    });

    await DisputeMessage.create({
      dispute_id: dispute.dispute_id,
      order_id: order.order_id,
      sender_id: req.user.id,
      sender_role: "buyer",
      sender_name: order.buyer_name,
      message: description || title || "Buyer opened a dispute.",
    });

    order.status = "DISPUTED";
    order.payment_status = "ON_HOLD";
    order.timeline.push({
      status: "DISPUTED",
      at: now,
      by: "buyer",
      by_id: req.user.id,
      note: `Dispute ${dispute.dispute_id} opened (${disputeType}). Payment ON_HOLD. Seller ${SLA.SELLER_RESPONSE_HOURS}h window started.`,
    });
    await order.save();

    await Package.updateMany(
      { order_id: order.order_id, status: { $in: ["SHIPPED", "DELIVERED", "COMPLETED"] } },
      { $set: { status: "DISPUTED" } }
    );

    try {
      // Only the dispute's parties + admins (previously broadcast to EVERY socket).
      const { emitToUser, emitToAdmins } = require("../lib/socket");
      const evt = {
        order_id: order.order_id,
        dispute_id: dispute.dispute_id,
        buyer_id: req.user.id,
        seller_id: order.primary_seller_id,
        dispute_type: disputeType,
      };
      emitToUser("buyer", req.user.id, "order:dispute-opened", evt);
      if (order.primary_seller_id) emitToUser("seller", order.primary_seller_id, "order:dispute-opened", evt);
      emitToAdmins("order:dispute-opened", evt);
    } catch (socketErr) {
      console.warn("[orders] Socket.io dispute event emit failed:", socketErr.message);
    }

    await notifyAll({
      buyer_id: req.user.id,
      seller_id: order.primary_seller_id,
      title: "Dispute Opened — payment on hold",
      message: `Dispute ${dispute.dispute_id} for order ${order.order_id}. Seller must respond within ${SLA.SELLER_RESPONSE_HOURS}h.`,
      type: "dispute",
      ref_id: dispute.dispute_id,
    });

    return res.status(201).json({
      success: true,
      message: "Dispute opened. Payment on hold. Seller has 48 hours to respond.",
      dispute,
      evidence_required: confirmation === "PROBLEM" && categoryRequiresBuyerEvidence(disputeType),
      sla: {
        seller_response_hours: SLA.SELLER_RESPONSE_HOURS,
        seller_response_deadline: dispute.seller_response_deadline,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ---------- Step 6 Option A: buyer submits review ----------
router.post("/:order_id/review", requireBuyer, async (req, res) => {
  try {
    const {
      rating, comment, title, recommend,
      ai_suggested_rating, ai_used, ai_generated, ai_provider,
      voice_agent, skip_voice,
    } = req.body || {};

    // Validate rating: must be 0.5–5 in 0.5 steps
    const r = Number(rating);
    if (!Number.isFinite(r) || r < 0.5 || r > 5 || Math.abs(r * 2 - Math.round(r * 2)) > 1e-9) {
      return res.status(400).json({
        success: false,
        error: "rating must be 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, or 5",
      });
    }

    const order = await Order.findOne({ order_id: req.params.order_id, buyer_id: req.user.id });
    if (!order) return res.status(404).json({ success: false, error: "Order not found" });

    // Guard: check if review already exists for ALL products
    const existingReviews = await Review.find({
      order_id: order.order_id,
      buyer_id: req.user.id,
    });
    if (existingReviews.length >= order.items.length) {
      return res.status(400).json({ success: false, error: "All products in this order have already been reviewed" });
    }

    // Create one Review row per product in the order
    const reviews = [];
    for (const item of order.items) {
      const existing = await Review.findOne({
        product_id: item.product_id,
        order_id: order.order_id,
        buyer_id: req.user.id,
      });
      if (existing) continue; // one review per product per order

      const review = await Review.create({
        review_id: generateReviewId(),
        product_id: item.product_id,
        order_id: order.order_id,
        package_id: "",
        buyer_id: req.user.id,
        buyer_name: order.buyer_name,
        seller_id: item.seller_id,
        rating: r,
        title: (title || "").slice(0, 120),
        comment: comment || "",
        would_recommend: recommend !== false,
        visible: true,
        ai_suggested_rating: ai_suggested_rating != null ? Number(ai_suggested_rating) : null,
        ai_used: !!ai_used,
        ai_generated: !!ai_generated,
        ai_provider: ai_provider || "",
      });
      reviews.push(review);
    }

    let voiceResult = null;
    if (!skip_voice && reviews.length && String(comment || "").trim()) {
      voiceResult = await attachReviewVoices(reviews, {
        comment,
        rating: r,
        voice_agent: normalizeAgent(voice_agent),
        order_id: order.order_id,
      });
    }

    order.timeline.push({
      status: order.status,
      at: new Date(),
      by: "buyer",
      by_id: req.user.id,
      note: `Buyer submitted ${reviews.length} review(s) with rating ${r}/5.${ai_generated ? " (AI-generated comment)" : ""}${voiceResult?.ok ? " + voice" : ""}`,
    });
    await order.save();

    await notifySellerAndAdmin({
      seller_id: order.primary_seller_id,
      title: "New Review Received",
      message: `Buyer rated order ${order.order_id} ${r}/5 stars. Comment: ${comment || "(none)"}`,
      type: "review",
      ref_id: order.order_id,
      payload: { rating: r, product_ids: reviews.map(rv => rv.product_id) },
    });

    return res.status(201).json({
      success: true,
      message: `${reviews.length} review(s) submitted.`,
      reviews,
      voice: voiceResult,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ---------- seller fetches order by hashed token (Big-Task-Batch2 §Seller Orders #10) ----------
// GET /api/orders/by-token/:token — returns the order + packages for a seller
// who opened a link like /seller/orders/ORD-2026-31207?t=<token>.
// SECURITY: the token alone is NOT a credential. It used to be (no auth here), so anyone
// holding a link — and buyers, who received the token in their own order JSON — could read
// the buyer's name, email, phone and address. Now the caller must be signed in as a seller
// with a package in that order (only their own packages are returned) or as an admin.
router.get("/by-token/:token", authenticate, async (req, res) => {
  try {
    const { role, id } = req.user;
    if (role !== "seller" && role !== "admin") return forbid(res);
    const token = String(req.params.token || "").trim();
    if (!token || token.length < 12) {
      return res.status(400).json({ success: false, error: "Invalid token" });
    }
    const order = await Order.findOne({ seller_view_token: token }).lean();
    if (!order) return res.status(404).json({ success: false, error: "Order not found for this token" });
    const pkgFilter = role === "seller" ? { order_id: order.order_id, seller_id: id } : { order_id: order.order_id };
    const packages = await Package.find(pkgFilter).lean();
    // Same answer as an unknown token, so a seller cannot probe other sellers' orders.
    if (role === "seller" && packages.length === 0) {
      return res.status(404).json({ success: false, error: "Order not found for this token" });
    }
    return res.json({ success: true, order, packages });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
