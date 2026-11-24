/**
 * Dispute routes — chat, seller 48h response, admin resolution, SLA snapshots.
 * Mounted at /api/disputes
 */
const express = require("express");
const router = express.Router();

const Dispute = require("../models/Dispute");
const DisputeMessage = require("../models/DisputeMessage");
const Order = require("../models/Order");
const Package = require("../models/Package");
const Buyer = require("../models/Buyer");
const Seller = require("../models/Seller");
const AdminWallet = require("../models/AdminWallet");
const { restoreStock } = require("../services/stockService");
const { adjustBnplAfterOrderCancel } = require("../lib/bnplFinanceAdjust");

const { requireAdmin, requireBuyer, requireSeller, authenticate } = require("../lib/auth");
const { forbid } = require("../lib/authorize");
// Participant check shared with the Socket.IO layer (identity = req.user).
const { isDisputeParticipant: isParticipant } = require("../lib/disputeAccess");
const { saveDisputeUploadAsync, makeDisputeUploadMiddleware } = require("../lib/storage");
// Evidence is private: responses carry short-lived signed links, never storage paths.
const { presentDispute, presentEvidence } = require("../lib/privateFiles");
const { pushNotification, notifyAll } = require("../lib/notify");
const { emitDisputeMessage } = require("../lib/socket");
const {
  buildSlaSnapshot,
  SELLER_ACTIONS,
  ADMIN_OUTCOMES,
  adminResolutionDeadline,
  appealDeadline,
  SLA,
  DISPUTE_CATEGORIES,
} = require("../lib/disputeSla");

const disputeUpload = makeDisputeUploadMiddleware();

async function postSystem(dispute, text) {
  const msg = await DisputeMessage.create({
    dispute_id: dispute.dispute_id,
    order_id: dispute.order_id,
    sender_id: "system",
    sender_role: "admin",
    sender_name: "System",
    is_system: true,
    message: text,
  });
  emitDisputeMessage(dispute.dispute_id, msg.toObject());
  return msg;
}

router.get("/meta/sla", (_req, res) => {
  return res.json({
    success: true,
    sla: SLA,
    categories: DISPUTE_CATEGORIES.filter((c) => c.id !== "poor_quality"),
    seller_actions: SELLER_ACTIONS,
    admin_outcomes: ADMIN_OUTCOMES,
  });
});

router.get("/", authenticate, async (req, res) => {
  try {
    // role/id come from the verified JWT; query values may only restate them.
    const { role, id } = req.user;
    const { filter } = req.query;
    if (req.query.role && req.query.role !== role) return forbid(res);
    if (role !== "admin" && req.query.id && req.query.id !== id) return forbid(res);
    const q = {};
    if (role === "buyer") q.buyer_id = id;
    else if (role === "seller") q.seller_id = id;
    else if (role === "admin") {
      if (filter === "open") q.status = { $nin: ["RESOLVED", "CANCELLED"] };
      if (filter === "overdue") {
        q.status = { $in: ["ADMIN_REVIEW_PENDING", "UNDER_REVIEW", "SELLER_RESPONSE_PENDING"] };
        q.$or = [
          { seller_response_deadline: { $lte: new Date() } },
          { admin_resolution_deadline: { $lte: new Date() } },
        ];
      }
    } else {
      return res.status(400).json({ success: false, error: "role must be buyer, seller, or admin" });
    }

    const disputes = await Dispute.find(q).sort({ created_at: -1 }).lean();

const orderIds = Array.from(
  new Set(disputes.map((d) => d.order_id).filter(Boolean))
);

const buyerIds = Array.from(
  new Set(disputes.map((d) => d.buyer_id).filter(Boolean))
);

const sellerIds = Array.from(
  new Set(disputes.map((d) => d.seller_id).filter(Boolean))
);

const [orders, buyers, sellers] = await Promise.all([
  Order.find({ order_id: { $in: orderIds } }).lean(),
  Buyer.find({ buyer_id: { $in: buyerIds } }).lean(),
  Seller.find({ seller_id: { $in: sellerIds } }).lean(),
]);

const orderMap = {};
for (const o of orders) orderMap[o.order_id] = o;

const buyerMap = {};
for (const b of buyers) buyerMap[b.buyer_id] = b.name;

const sellerMap = {};
for (const s of sellers) {
  sellerMap[s.seller_id] = s.name || s.business_name;
}

const enriched = disputes.map((d) => {
  const o = orderMap[d.order_id];

  const itemTitles = (o?.items || [])
    .map((it) => it.title)
    .filter(Boolean);

  const orderName =
    itemTitles.length > 0
      ? itemTitles.length === 1
        ? itemTitles[0]
        : `${itemTitles[0]} + ${itemTitles.length - 1} more`
      : d.title || `Order ${d.order_id}`;

  const buyerName =
    o?.buyer_name || buyerMap[d.buyer_id] || d.buyer_id;

  const sellerName =
    sellerMap[d.seller_id] || d.seller_id;

  return {
    ...presentDispute(d),
    order_name: orderName,
    buyer_name: buyerName,
    seller_name: sellerName,
    buyer_email: o?.buyer_email || "",
    order_amount: o?.total_amount || d.order_amount || 0,
    items_count: o?.items_count || (o?.items || []).length,
    items: o?.items || [],
    order_status: o?.status || "",
    sla: buildSlaSnapshot(d, o || {}),
  };
});

return res.json({ success: true, disputes: enriched });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.get("/:dispute_id", authenticate, async (req, res) => {
  try {
    const dispute = await Dispute.findOne({ dispute_id: req.params.dispute_id }).lean();
    if (!dispute) return res.status(404).json({ success: false, error: "Dispute not found" });
    if (!isParticipant(dispute, req.user)) return forbid(res);

    const messages = await DisputeMessage.find({ dispute_id: dispute.dispute_id })
      .sort({ created_at: 1 })
      .lean();
    const order = await Order.findOne({ order_id: dispute.order_id }).lean();

    return res.json({
      success: true,
      dispute: presentDispute(dispute),
      messages,
      order: order
        ? {
            order_id: order.order_id,
            status: order.status,
            payment_status: order.payment_status,
            total_amount: order.total_amount,
            delivered_at: order.delivered_at,
            items: order.items,
          }
        : null,
      sla: buildSlaSnapshot(dispute, order || {}),
      seller_actions: SELLER_ACTIONS,
      admin_outcomes: ADMIN_OUTCOMES,
      categories: DISPUTE_CATEGORIES,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post("/:dispute_id/messages", authenticate, async (req, res) => {
  try {
    // Sender identity is ALWAYS the verified caller; body from_role/from_id/from_name are ignored.
    const from_role = req.user.role;
    const from_id = req.user.id;
    const from_name = req.user.name || "";
    const { message } = req.body || {};
    if (!message || typeof message !== "string") {
      return res.status(400).json({ success: false, error: "message is required" });
    }

    const dispute = await Dispute.findOne({ dispute_id: req.params.dispute_id });
    if (!dispute) return res.status(404).json({ success: false, error: "Dispute not found" });
    if (!isParticipant(dispute, req.user)) return forbid(res);

    if (dispute.chat_locked || ["RESOLVED", "CANCELLED"].includes(dispute.status)) {
      return res.status(400).json({ success: false, error: `Dispute is ${dispute.status}. Chat is closed.` });
    }
    if ((dispute.muted_roles || []).includes(from_role)) {
      return res.status(403).json({ success: false, error: "You are muted in this dispute (read-only)." });
    }

    const msg = await DisputeMessage.create({
      dispute_id: dispute.dispute_id,
      order_id: dispute.order_id,
      sender_id: from_id,
      sender_role: from_role,
      sender_name: from_name || "",
      message,
    });

    if (from_role === "seller") {
      if (["OPEN", "SELLER_RESPONSE_PENDING"].includes(dispute.status) || !dispute.seller_responded_at) {
        dispute.seller_responded_at = new Date();
        dispute.seller_response_note = message;
        dispute.status = "ADMIN_REVIEW_PENDING";
        dispute.escalated_at = new Date();
        await dispute.save();
        await postSystem(dispute, `Seller replied in chat: "${message.slice(0, 120)}${message.length > 120 ? "…" : ""}". Case moved to Admin Review.`);
      }
    } else if (dispute.status === "OPEN") {
      dispute.status = "SELLER_RESPONSE_PENDING";
      await dispute.save();
    }

    emitDisputeMessage(dispute.dispute_id, msg.toObject());

    const recipients = [
      { id: dispute.buyer_id, role: "buyer" },
      { id: dispute.seller_id, role: "seller" },
      { id: "admin", role: "admin" },
    ].filter((r) => !(r.role === from_role && (r.id === from_id || from_role === "admin")));

    await Promise.all(
      recipients.map((r) =>
        pushNotification({
          recipient_id: r.id,
          recipient_role: r.role,
          title: `New message in dispute ${dispute.dispute_id}`,
          message: `${from_name || from_role}: ${message.slice(0, 120)}${message.length > 120 ? "…" : ""}`,
          type: "dispute",
          ref_id: dispute.dispute_id,
        })
      )
    );

    return res.status(201).json({ success: true, message: "Message sent.", msg });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/** Reject non-owners before multer parses any uploaded file. */
async function requireDisputeBuyer(req, res, next) {
  try {
    const d = await Dispute.findOne({ dispute_id: req.params.dispute_id }).lean();
    if (!d) return res.status(404).json({ success: false, error: "Dispute not found" });
    if (d.buyer_id !== req.user.id) {
      return res.status(403).json({ success: false, error: "Only the dispute buyer can upload evidence." });
    }
    next();
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

router.post("/:dispute_id/evidence", requireBuyer, requireDisputeBuyer, disputeUpload, async (req, res) => {
  try {
    const { description } = req.body || {};

    const dispute = await Dispute.findOne({ dispute_id: req.params.dispute_id });
    if (!dispute) return res.status(404).json({ success: false, error: "Dispute not found" });

    // Mandatory ownership: only this dispute's buyer (from the JWT) may upload.
    if (dispute.buyer_id !== req.user.id) {
      return res.status(403).json({ success: false, error: "Only the dispute buyer can upload evidence." });
    }

    const files = req.files || [];
    if (!files.length) return res.status(400).json({ success: false, error: "No files uploaded" });
    if (files.length > 5) return res.status(400).json({ success: false, error: "Max 5 files per upload" });

    const partyCount = (dispute.evidence || []).filter((e) => e.uploaded_by === "buyer").length;
    if (partyCount + files.length > 10) {
      return res.status(400).json({ success: false, error: "Max 10 evidence files per party" });
    }

    const evidenceEntries = [];
    for (const f of files) {
      if (f.size > 10 * 1024 * 1024) {
        return res.status(400).json({ success: false, error: "Max 10MB per file" });
      }
      const relPath = await saveDisputeUploadAsync(dispute.dispute_id, f.originalname, f.buffer);
      evidenceEntries.push({
        file_path: relPath,
        original_name: f.originalname,
        mime_type: f.mimetype,
        uploaded_by: "buyer",
        uploaded_at: new Date(),
        description: description || "",
      });
    }

    dispute.evidence.push(...evidenceEntries);
    await dispute.save();
    await postSystem(dispute, `Buyer uploaded ${evidenceEntries.length} evidence file(s).`);

    return res.status(201).json({
      success: true,
      message: `${files.length} file(s) uploaded as evidence.`,
      evidence: presentEvidence(evidenceEntries).map((e) => ({
        original_name: e.original_name,
        url: e.url,
        uploaded_by: e.uploaded_by,
      })),
    });
 } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
}
});

/**
 * ============================================================================
 * DELEGATE PATTERN (University demo) — Seller dispute responses
 * ============================================================================
 * In C#, a "delegate" is a type-safe pointer to a method: you store a function
 * in a variable and call it later, without hard-coding which method runs.
 *
 * JavaScript has no `delegate` keyword, but the same idea is a FUNCTION REFERENCE
 * (callback). Below, each seller action is a separate async function. We store
 * those functions in a map (`sellerResponseDelegates`). At runtime we look up
 * the function by action name and invoke it — that lookup+call is the delegate use.
 *
 * Benefit vs if/else: the route only says "run the handler for this action".
 * Adding a new seller option = add one function to the map, not grow a long chain.
 * ============================================================================
 */

/**
 * Shared context passed into every seller-response delegate.
 * @typedef {object} SellerRespondCtx
 * @property {object} dispute  Mongoose dispute document
 * @property {object|null} order  Parent order (may be null)
 * @property {Date} now
 * @property {string} note
 * @property {string} [tracking_number]
 */

/** Delegate: seller accepts full refund → close dispute, refund buyer. */
async function handleAcceptFullRefund(ctx) {
  const { dispute, order, now } = ctx;
  dispute.status = "RESOLVED";
  dispute.decision = "accept_full_refund";
  dispute.outcome_code = "CLOSED_BUYER_WINS_FULL_REFUND";
  dispute.decided_at = now;
  dispute.chat_locked = true;
  dispute.appeal_deadline = appealDeadline(now);
  await dispute.save();
  if (order) {
    order.status = "CANCELLED";
    order.payment_status = "REFUNDED";
    order.timeline.push({
      status: "CANCELLED",
      at: now,
      by: "seller",
      note: `Seller accepted full refund on dispute ${dispute.dispute_id}.`,
    });
    await order.save();
    await Package.updateMany({ order_id: order.order_id }, { $set: { status: "CANCELLED" } });
  }
  await postSystem(dispute, "Seller accepted a full refund. Order closed as refunded.");
}

/** Delegate: seller offers partial refund → wait for buyer accept/reject. */
async function handleOfferPartialRefund(ctx) {
  const { dispute } = ctx;
  dispute.status = "BUYER_REVIEW_PENDING";
  await dispute.save();
  await postSystem(
    dispute,
    `Seller offered a partial refund (${dispute.seller_offer_percent || "?"}%). Buyer can accept or reject.`
  );
}

/** Delegate: seller offers replacement → wait for buyer accept/reject. */
async function handleOfferReplacement(ctx) {
  const { dispute, tracking_number } = ctx;
  dispute.status = "BUYER_REVIEW_PENDING";
  await dispute.save();
  await postSystem(
    dispute,
    `Seller offered a replacement (tracking: ${tracking_number || "pending"}). Buyer can accept or reject.`
  );
}

/** Delegate: seller rejects dispute → escalate to admin (5-day SLA starts). */
async function handleRejectDispute(ctx) {
  const { dispute, now, note } = ctx;
  dispute.status = "ADMIN_REVIEW_PENDING";
  dispute.escalated_at = now;
  dispute.escalation_reason = "seller_rejected";
  dispute.admin_resolution_deadline = adminResolutionDeadline(now);
  await dispute.save();
  await postSystem(
    dispute,
    `Seller rejected the dispute${note ? `: ${note}` : ""}. Escalated to admin.`
  );
}

/**
 * Delegate map: action id → handler function.
 * Each value is a delegate (function reference). We do NOT call them here —
 * we only register them. Invocation happens later via sellerResponseDelegates[action](...).
 */
const sellerResponseDelegates = {
  accept_full_refund: handleAcceptFullRefund,
  offer_partial_refund: handleOfferPartialRefund,
  offer_replacement: handleOfferReplacement,
  reject_dispute: handleRejectDispute,
};

/** Seller pre-arbitration response (48h window) — uses delegate map above. */
router.post("/:dispute_id/seller-respond", requireSeller, async (req, res) => {
  try {
    const { action, note, refund_percent, tracking_number } = req.body || {};
    const allowed = SELLER_ACTIONS.map((a) => a.id);
    if (!allowed.includes(action)) {
      return res.status(400).json({ success: false, error: `action must be one of: ${allowed.join(", ")}` });
    }

    const dispute = await Dispute.findOne({ dispute_id: req.params.dispute_id });
    if (!dispute) return res.status(404).json({ success: false, error: "Dispute not found" });
    if (dispute.seller_id !== req.user.id) {
      return res.status(403).json({ success: false, error: "Not your dispute" });
    }
    if (!["SELLER_RESPONSE_PENDING", "OPEN"].includes(dispute.status)) {
      return res.status(400).json({ success: false, error: `Cannot respond in status ${dispute.status}` });
    }

    const now = new Date();
    dispute.seller_responded_at = now;
    dispute.seller_response_action = action;
    dispute.seller_response_note = note || "";
    if (refund_percent != null) dispute.seller_offer_percent = Number(refund_percent);
    if (tracking_number) dispute.seller_replacement_tracking = tracking_number;

    const order = await Order.findOne({ order_id: dispute.order_id });

    // --- DELEGATE INVOCATION ---
    // 1) Look up the function reference for this action (the "delegate").
    // 2) Call it. The route does not use if/else for business outcomes.
    const handler = sellerResponseDelegates[action]; // delegate = function pointer
    if (!handler) {
      return res.status(400).json({ success: false, error: `No delegate registered for action: ${action}` });
    }
    await handler({
      dispute,
      order,
      now,
      note: note || "",
      tracking_number: tracking_number || "",
    });

    await notifyAll({
      buyer_id: dispute.buyer_id,
      seller_id: dispute.seller_id,
      title: "Seller responded to dispute",
      message: `Dispute ${dispute.dispute_id}: seller chose ${action}.`,
      type: "dispute",
      ref_id: dispute.dispute_id,
    });

    return res.json({ success: true, dispute: presentDispute(dispute), sla: buildSlaSnapshot(dispute.toObject(), order || {}) });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/** Buyer accepts/rejects seller offer. */
router.post("/:dispute_id/buyer-review", requireBuyer, async (req, res) => {
  try {
    const { accept } = req.body || {};
    const dispute = await Dispute.findOne({ dispute_id: req.params.dispute_id });
    if (!dispute) return res.status(404).json({ success: false, error: "Dispute not found" });
    if (dispute.buyer_id !== req.user.id) {
      return res.status(403).json({ success: false, error: "Not your dispute" });
    }
    if (dispute.status !== "BUYER_REVIEW_PENDING") {
      return res.status(400).json({ success: false, error: "No seller offer pending" });
    }

    const now = new Date();
    const order = await Order.findOne({ order_id: dispute.order_id });

    if (accept) {
      dispute.status = "RESOLVED";
      dispute.decision = dispute.seller_response_action;
      dispute.outcome_code =
        dispute.seller_response_action === "offer_replacement"
          ? "CLOSED_REPLACEMENT"
          : "CLOSED_BUYER_WINS_PARTIAL_REFUND";
      dispute.decided_at = now;
      dispute.chat_locked = true;
      dispute.appeal_deadline = appealDeadline(now);
      await dispute.save();
      if (order) {
        if (dispute.seller_response_action === "offer_replacement") {
          order.status = "CONFIRMED";
          order.payment_status = "ON_HOLD";
        } else {
          order.status = "CANCELLED";
          order.payment_status = "PARTIAL_RELEASED";
        }
        order.timeline.push({
          status: order.status,
          at: now,
          by: "buyer",
          note: `Buyer accepted seller offer (${dispute.seller_response_action}).`,
        });
        await order.save();
      }
      await postSystem(dispute, "Buyer accepted the seller's offer. Dispute resolved.");
    } else {
      dispute.status = "ADMIN_REVIEW_PENDING";
      dispute.escalated_at = now;
      dispute.escalation_reason = "buyer_rejected_offer";
      dispute.admin_resolution_deadline = adminResolutionDeadline(now);
      await dispute.save();
      await postSystem(dispute, "Buyer rejected the seller's offer. Escalated to admin.");
    }

    return res.json({ success: true, dispute: presentDispute(dispute) });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post("/:dispute_id/admin-decision", requireAdmin, async (req, res) => {
  try {
    const { decision, notes, refund_percent } = req.body || {};
    const outcome = ADMIN_OUTCOMES.find((o) => o.id === decision);
    // Support legacy RESOLVED / CANCELLED
    const legacyMap = {
      RESOLVED: "seller_wins",
      CANCELLED: "buyer_wins_full",
    };
    const outcomeId = outcome ? decision : legacyMap[decision];
    const resolvedOutcome = ADMIN_OUTCOMES.find((o) => o.id === outcomeId);
    if (!resolvedOutcome) {
      return res.status(400).json({
        success: false,
        error: `decision must be one of: ${ADMIN_OUTCOMES.map((o) => o.id).join(", ")}`,
      });
    }

    const dispute = await Dispute.findOne({ dispute_id: req.params.dispute_id });
    if (!dispute) return res.status(404).json({ success: false, error: "Dispute not found" });
    if (["RESOLVED", "CANCELLED"].includes(dispute.status) && dispute.decided_at) {
      return res.status(400).json({ success: false, error: `Dispute already ${dispute.status}` });
    }

    const now = new Date();
    dispute.status = "RESOLVED";
    dispute.admin_id = req.user.id;
    dispute.admin_notes = notes || "";
    dispute.decision = resolvedOutcome.id;
    dispute.outcome_code = resolvedOutcome.closesAs;
    dispute.refund_percent = refund_percent != null ? Number(refund_percent) : null;
    dispute.decided_at = now;
    dispute.chat_locked = true;
    dispute.appeal_deadline = appealDeadline(now);
    await dispute.save();

    const order = await Order.findOne({ order_id: dispute.order_id });
    if (!order) return res.status(404).json({ success: false, error: "Parent order not found" });

    const isSellerWins = resolvedOutcome.id === "seller_wins";
    const isBuyerWins = !isSellerWins; // all other outcomes collapse to Buyer Wins (Cancel & Refund)

    if (isSellerWins) {
      // Seller Wins: reset order to DELIVERED, set 2-day confirmation deadline
      order.status = "DELIVERED";
      order.seller_win_confirm_deadline = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);
      await Package.updateMany(
        { order_id: order.order_id, status: "DISPUTED" },
        { $set: { status: "DELIVERED" } }
      );
      order.timeline.push({
        status: "DELIVERED",
        at: now,
        by: "admin",
        by_id: req.user.id,
        note: `Dispute ${dispute.dispute_id} resolved in Seller's favor. Buyer given 2 days to confirm receipt before auto-completion.`,
      });
    } else {
      // Buyer Wins: Admin cancels order, restores stock, marks cash refund / debits BNPL
      order.status = "CANCELLED";
      order.payment_status = "CANCELLED";
      await Package.updateMany({ order_id: order.order_id }, { $set: { status: "CANCELLED" } });

      // Restore stock for all items
      await restoreStock(order.order_id);

      // If BNPL: reverse this order's financed slice on AdminWallet, then
      // shrink or void the bank facility (partial multi-seller safe).
      if (order.payment_method === "BNPL") {
        let wallet = await AdminWallet.findOne({ wallet_id: "admin_wallet_001" });
        if (wallet) {
          wallet.balance = (wallet.balance || 0) - order.total_amount;
          wallet.ledger.push({
            type: "DEBIT",
            amount: order.total_amount,
            description: `Dispute refund for cancelled BNPL order ${order.order_id} (${dispute.dispute_id})`,
            ref_order_id: order.order_id,
            ref_payout_id: dispute.dispute_id,
            at: now,
            by_admin_id: req.user.id,
          });
          await wallet.save();
        }
        if (order.bnpl_application_id) {
          await adjustBnplAfterOrderCancel({
            applicationNo: order.bnpl_application_id,
            cancelledOrderId: order.order_id,
            byId: req.user.id,
            reason: `Dispute ${dispute.dispute_id} buyer win`,
          });
        }
      }

      if (order.payment_method === "POLAR") {
        try {
          const { refundOrderShare } = require("../lib/polar/refund");
          const polarRefund = await refundOrderShare(order, {
            reason: "customer_request",
            comment: `Dispute ${dispute.dispute_id}`,
            adminId: req.user.id,
            stockAlreadyRestored: true,
          });
          if (polarRefund.refunded) order.payment_status = "REFUNDED";
          else if (polarRefund.error) {
            order.timeline.push({
              status: "CANCELLED",
              at: now,
              by: "admin",
              by_id: req.user.id,
              note: `Polar refund was not completed: ${polarRefund.error}`,
            });
          }
        } catch (polarErr) {
          console.error("[disputes] Polar refund failed:", polarErr.message);
          order.timeline.push({
            status: "CANCELLED",
            at: now,
            by: "admin",
            by_id: req.user.id,
            note: `Polar refund failed: ${polarErr.message}. Retry from Card Payments.`,
          });
        }
      }

      order.timeline.push({
        status: "CANCELLED",
        at: now,
        by: "admin",
        by_id: req.user.id,
        note: order.payment_method === "BNPL"
          ? `Dispute ${dispute.dispute_id} resolved in Buyer's favor. Order cancelled, stock restored, BNPL facility updated for bank.`
          : `Dispute ${dispute.dispute_id} resolved in Buyer's favor. Order cancelled and stock restored.`,
      });
    }
    await order.save();

    const decisionMessage = isSellerWins
      ? "Seller Wins. Order reset to Delivered with 2 days for buyer confirmation."
      : "Buyer Wins. Order cancelled and marked as Cash Refund. Stock restored.";

    await postSystem(dispute, `Admin decision: ${decisionMessage} Chat locked.`);

    await notifyAll({
      buyer_id: dispute.buyer_id,
      seller_id: dispute.seller_id,
      title: isSellerWins ? "Dispute Resolved — Seller Wins" : "Dispute Resolved — Buyer Wins",
      message: `Dispute ${dispute.dispute_id}: ${decisionMessage} ${notes || ""}`,
      type: "dispute",
      ref_id: dispute.dispute_id,
    });

    return res.json({
      success: true,
      message: `Dispute resolved: ${resolvedOutcome.label}`,
      dispute: presentDispute(dispute),
      order_status: order.status,
      payment_status: order.payment_status,
      appeal_deadline: dispute.appeal_deadline,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
