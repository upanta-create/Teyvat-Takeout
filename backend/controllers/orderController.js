import orderModel from "../models/orderModel.js";
import userModel from "../models/userModel.js";
import foodModel from "../models/foodModel.js";
import Stripe from "stripe";
import logger from "../utils/logger.js";
import { orderTransactionsCounter } from "../middleware/metrics.js";
import { sendOrderConfirmationEmail, sendStatusUpdateEmail } from "../utils/email.js";
import { cacheInvalidatePattern } from "../utils/cache.js";

const stripeApiKey = process.env.STRIPE_SECRET_KEY || "sk_test_placeholder_key";
const stripe = new Stripe(stripeApiKey);

// SSE client registry: Map<orderId, Set<res>>
const sseClients = new Map();

/**
 * Atomically reserves stock for each item using MongoDB conditional $inc.
 * Rolls back already-reserved items if any item lacks sufficient stock.
 */
const reserveOrderStock = async (items = []) => {
  const reserved = [];
  for (const item of items) {
    const foodId = item._id || item.foodId;
    const qty = Number(item.quantity) || 1;
    if (!foodId || typeof foodModel.findOneAndUpdate !== "function") continue;

    const updated = await foodModel.findOneAndUpdate(
      { _id: foodId, stock: { $gte: qty } },
      { $inc: { stock: -qty } },
      { new: true }
    );

    if (!updated) {
      // Roll back previous atomic reservations
      for (const prev of reserved) {
        await foodModel.findByIdAndUpdate(prev.foodId, { $inc: { stock: prev.qty } }).catch(() => {});
      }
      return { ok: false, failedItem: item.name || foodId };
    }
    reserved.push({ foodId, qty });
  }
  return { ok: true, reserved };
};

const restoreOrderStock = async (items = []) => {
  if (!Array.isArray(items) || typeof foodModel.findByIdAndUpdate !== "function") return;
  for (const item of items) {
    const foodId = item._id || item.foodId;
    const qty = Number(item.quantity) || 1;
    if (!foodId) continue;
    await foodModel.findByIdAndUpdate(foodId, { $inc: { stock: qty } }).catch(() => {});
  }
};

const placeOrder = async (req, res) => {
  const frontend_url = process.env.FRONTEND_URL || "http://localhost:5173";
  let reservedStock = [];
  try {
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    const reservation = await reserveOrderStock(items);
    if (!reservation.ok) {
      return res.status(409).json({
        success: false,
        message: `Insufficient stock for "${reservation.failedItem}"`,
      });
    }
    reservedStock = reservation.reserved;

    const newOrder = new orderModel({
      userId: req.body.userId,
      items,
      amount: req.body.amount,
      address: req.body.address,
    });
    await newOrder.save();
    await userModel.findByIdAndUpdate(req.body.userId, { cartData: {} });
    orderTransactionsCounter.inc({ status: "created" });
    if (reservedStock.length > 0) {
      await cacheInvalidatePattern("food:*");
    }

    const line_items = items.map((item) => ({
      price_data: { currency: "inr", product_data: { name: item.name }, unit_amount: Math.round(item.price * 100) },
      quantity: item.quantity,
    }));
    line_items.push({
      price_data: { currency: "inr", product_data: { name: "Standard Delivery Fee" }, unit_amount: 200 * 100 },
      quantity: 1,
    });

    let sessionUrl = `${frontend_url}/verify?success=true&orderId=${newOrder._id}`;
    if (
      process.env.STRIPE_SECRET_KEY &&
      !process.env.STRIPE_SECRET_KEY.toLowerCase().includes("placeholder") &&
      !process.env.STRIPE_SECRET_KEY.toLowerCase().includes("mock")
    ) {
      const session = await stripe.checkout.sessions.create({
        line_items,
        mode: "payment",
        metadata: { orderId: newOrder._id.toString(), userId: String(req.body.userId) },
        success_url: `${frontend_url}/verify?success=true&orderId=${newOrder._id}`,
        cancel_url: `${frontend_url}/verify?success=false&orderId=${newOrder._id}`,
      });
      sessionUrl = session.url;
    }

    logger.info("Order initiated successfully", { orderId: newOrder._id, userId: req.body.userId, amount: req.body.amount });
    res.json({ success: true, session_url: sessionUrl });
  } catch (error) {
    if (reservedStock.length > 0) {
      await restoreOrderStock(reservedStock.map((r) => ({ _id: r.foodId, quantity: r.qty })));
    }
    logger.error("Error creating checkout session", { error: error.message, userId: req.body.userId });
    res.json({ success: false, message: "Failed to create order checkout session" });
  }
};

const confirmPaidOrder = async (orderId, orderDoc = null) => {
  const order = orderDoc || (await orderModel.findById(orderId));
  orderTransactionsCounter.inc({ status: "paid" });
  broadcastOrderUpdate(orderId, { status: "Food Processing", payment: true });
  const user = order ? await userModel.findById(order.userId) : null;
  if (order && user && user.email) {
    sendOrderConfirmationEmail({
      to: user.email,
      name: user.name,
      orderId,
      items: order.items,
      total: order.amount,
      address: order.address,
    });
  }
};

const verifyOrder = async (req, res) => {
  const { orderId, success } = req.body;
  try {
    if (success === "true" || success === true) {
      const existing = await orderModel.findById(orderId);
      if (existing && existing.payment === true) {
        return res.json({ success: true, message: "Payment Already Verified" });
      }
      await orderModel.findByIdAndUpdate(orderId, { payment: true });
      await confirmPaidOrder(orderId, existing);
      logger.info("Order payment confirmed", { orderId });
      res.json({ success: true, message: "Payment Verified" });
    } else {
      const deletedOrder = await orderModel.findByIdAndDelete(orderId);
      if (deletedOrder?.items) {
        await restoreOrderStock(deletedOrder.items);
        await cacheInvalidatePattern("food:*");
      }
      orderTransactionsCounter.inc({ status: "cancelled" });
      logger.warn("Order payment failed or cancelled", { orderId });
      res.json({ success: false, message: "Payment Not Completed" });
    }
  } catch (error) {
    logger.error("Error during order payment verification", { error: error.message, orderId });
    res.json({ success: false, message: "Verification failed" });
  }
};

/**
 * Stripe Webhook endpoint for signature-verified, idempotent payment & stock reconciliation.
 * Requires raw request body (mounted via express.raw in server.js).
 */
const stripeWebhook = async (req, res) => {
  const sig = req.headers["stripe-signature"];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!webhookSecret) {
    logger.error("STRIPE_WEBHOOK_SECRET not configured");
    return res.status(500).json({ success: false, message: "Webhook secret not configured" });
  }

  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
  } catch (err) {
    logger.warn("Stripe webhook signature verification failed", { error: err.message });
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    const session = event.data?.object;
    const orderId = session?.metadata?.orderId;

    if (event.type === "checkout.session.completed" && orderId) {
      // Atomic idempotency guard: transition payment false -> true only once
      const updated = await orderModel.findOneAndUpdate(
        { _id: orderId, payment: false },
        { $set: { payment: true } },
        { new: true }
      );
      if (updated) {
        await confirmPaidOrder(orderId, updated);
        logger.info("Stripe webhook confirmed order payment", { orderId, eventId: event.id });
      }
    } else if (event.type === "checkout.session.expired" && orderId) {
      const deleted = await orderModel.findOneAndDelete({ _id: orderId, payment: false });
      if (deleted?.items) {
        await restoreOrderStock(deleted.items);
        await cacheInvalidatePattern("food:*");
      }
      orderTransactionsCounter.inc({ status: "cancelled" });
      logger.info("Stripe webhook expired unpaid order and restored stock", { orderId, eventId: event.id });
    }

    res.json({ received: true });
  } catch (error) {
    logger.error("Error processing Stripe webhook event", { error: error.message, type: event.type });
    res.status(500).json({ success: false, message: "Webhook handler error" });
  }
};

const userOrders = async (req, res) => {
  try {
    const orders = await orderModel.find({ userId: req.body.userId }).sort({ date: -1 });
    res.json({ success: true, data: orders });
  } catch (error) {
    logger.error("Error fetching user order history", { error: error.message, userId: req.body.userId });
    res.json({ success: false, message: "Error fetching orders" });
  }
};

const listOrders = async (req, res) => {
  try {
    const userData = await userModel.findById(req.body.userId);
    if (userData && userData.role === "admin") {
      const orders = await orderModel.find({}).sort({ date: -1 });
      res.json({ success: true, data: orders });
    } else {
      logger.warn("Unauthorized admin order list access attempt", { userId: req.body.userId });
      res.status(403).json({ success: false, message: "Admin access required" });
    }
  } catch (error) {
    logger.error("Error fetching admin order list", { error: error.message });
    res.json({ success: false, message: "Error loading orders" });
  }
};

const updateStatus = async (req, res) => {
  try {
    const userData = await userModel.findById(req.body.userId);
    if (userData && userData.role === "admin") {
      await orderModel.findByIdAndUpdate(req.body.orderId, { status: req.body.status });
      broadcastOrderUpdate(req.body.orderId, { status: req.body.status });
      const order = await orderModel.findById(req.body.orderId);
      const customer = order ? await userModel.findById(order.userId) : null;
      if (order && customer && customer.email) {
        sendStatusUpdateEmail({ to: customer.email, name: customer.name, orderId: req.body.orderId, status: req.body.status });
      }
      logger.info("Order status updated", { orderId: req.body.orderId, status: req.body.status });
      res.json({ success: true, message: "Status updated successfully" });
    } else {
      res.status(403).json({ success: false, message: "Admin access required" });
    }
  } catch (error) {
    logger.error("Error updating order status", { error: error.message, orderId: req.body.orderId });
    res.json({ success: false, message: "Error updating status" });
  }
};

/**
 * Server-Sent Events endpoint for real-time order tracking.
 */
const trackOrder = async (req, res) => {
  const { orderId } = req.params;
  const userId = req.userId || req.body?.userId;
  try {
    const order = await orderModel.findById(orderId);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    if (order.userId.toString() !== userId) {
      return res.status(403).json({ success: false, message: "Access denied" });
    }
    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });
    res.flushHeaders();
    res.write(`data: ${JSON.stringify({ status: order.status, payment: order.payment })}\n\n`);
    if (!sseClients.has(orderId)) sseClients.set(orderId, new Set());
    sseClients.get(orderId).add(res);
    logger.info("SSE client connected for order tracking", { orderId, userId });
    const heartbeat = setInterval(() => {
      res.write(": heartbeat\n\n");
    }, 30000);
    req.on("close", () => {
      clearInterval(heartbeat);
      const clients = sseClients.get(orderId);
      if (clients) {
        clients.delete(res);
        if (clients.size === 0) sseClients.delete(orderId);
      }
      logger.info("SSE client disconnected", { orderId });
    });
  } catch (error) {
    logger.error("SSE tracking error", { error: error.message, orderId });
    res.status(500).json({ success: false, message: "Tracking unavailable" });
  }
};

const broadcastOrderUpdate = (orderId, data) => {
  const clients = sseClients.get(orderId.toString());
  if (clients && clients.size > 0) {
    const payload = `data: ${JSON.stringify({ ...data, timestamp: new Date().toISOString() })}\n\n`;
    for (const client of clients) {
      try { client.write(payload); } catch (_) {}
    }
    logger.info("SSE broadcast sent", { orderId, clients: clients.size, data });
  }
};

export { placeOrder, verifyOrder, stripeWebhook, userOrders, listOrders, updateStatus, trackOrder };
