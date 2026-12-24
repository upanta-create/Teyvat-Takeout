import express from "express";
import cors from "cors";
import crypto from "crypto";
import os from "os";
import mongoose from "mongoose";
import "dotenv/config";
import { connectDB } from "./config/db.js";
import foodRouter from "./routes/foodRoute.js";
import userRouter from "./routes/userRoute.js";
import cartRouter from "./routes/cartRoute.js";
import orderRouter from "./routes/orderRoute.js";
import reviewRouter from "./routes/reviewRoute.js";
import categoryRouter from "./routes/categoryRoute.js";
import { streamGridFSImage } from "./utils/gridfs.js";
import redisClient, { pingRedis } from "./utils/cache.js";
import logger from "./utils/logger.js";
import { metricsMiddleware, register } from "./middleware/metrics.js";
import { stripeWebhook } from "./controllers/orderController.js";
import { swaggerUi, swaggerSpec } from "./utils/swagger.js";

// Initialize Express server
const app = express();
const port = process.env.PORT || 4000;

// Stripe Webhook requires raw body for signature verification (must precede express.json)
app.post("/api/order/webhook", express.raw({ type: "application/json" }), stripeWebhook);

// Core Middleware
app.use(express.json());
app.use(cors());

// Support & Incident Correlation Middleware (X-Request-Id)
app.use((req, res, next) => {
  const requestId = req.headers["x-request-id"] || crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);
  next();
});

// Prometheus RED Metrics Instrumentation Middleware
app.use(metricsMiddleware);

// Connect to MongoDB
connectDB();

// -------------------------------------------------------------
// SRE & Cloud Support Probes
// -------------------------------------------------------------

// Kubernetes Liveness Probe: Verifies process is alive and responsive
app.get("/healthz", (req, res) => {
  const mem = process.memoryUsage();
  res.status(200).json({
    status: "healthy",
    uptimeSeconds: Math.floor(process.uptime()),
    podName: process.env.HOSTNAME || os.hostname(),
    memoryMb: {
      rss: Math.round(mem.rss / (1024 * 1024)),
      heapUsed: Math.round(mem.heapUsed / (1024 * 1024)),
    },
    timestamp: new Date().toISOString()
  });
});

// Kubernetes Readiness & Support Diagnostics Probe: Checks MongoDB + Redis
app.get("/ready", async (req, res) => {
  const isDbReady = mongoose.connection.readyState === 1;
  let dbLatencyMs = null;

  if (isDbReady && mongoose.connection.db) {
    try {
      const dbStart = Date.now();
      await mongoose.connection.db.admin().ping();
      dbLatencyMs = Date.now() - dbStart;
    } catch (err) {
      logger.warn("MongoDB ping failed in /ready probe", { requestId: req.requestId, error: err.message });
    }
  }

  const redisStatus = await pingRedis();

  if (isDbReady) {
    res.status(200).json({
      status: redisStatus.status === "connected" ? "ready" : "ready_degraded_cache",
      dependencies: {
        database: { provider: "mongodb", status: "connected", latencyMs: dbLatencyMs },
        cache: { provider: "redis", ...redisStatus }
      },
      timestamp: new Date().toISOString()
    });
  } else {
    res.status(503).json({
      status: "unready",
      dependencies: {
        database: { provider: "mongodb", status: "disconnected", latencyMs: null },
        cache: { provider: "redis", ...redisStatus }
      },
      timestamp: new Date().toISOString()
    });
  }
});

// Prometheus Scraping Endpoint for Prometheus Operator / ServiceMonitor
app.get("/metrics", async (req, res) => {
  try {
    res.set("Content-Type", register.contentType);
    res.end(await register.metrics());
  } catch (ex) {
    logger.error("Error scraping prometheus metrics", { error: ex.message });
    res.status(500).end(ex);
  }
});

// -------------------------------------------------------------
// Application REST API Routes
// -------------------------------------------------------------
// GridFS and Local Image Streamer
app.get("/images/:filename", streamGridFSImage);
app.use("/images", express.static("uploads"));

app.use("/api/food", foodRouter);
app.use("/api/category", categoryRouter);
app.use("/api/user", userRouter);
app.use("/api/cart", cartRouter);
app.use("/api/order", orderRouter);
app.use("/api/review", reviewRouter);

// Swagger Interactive API Documentation — OpenAPI 3.0
app.use("/api/docs", swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
  customSiteTitle: "Teyvat Takeout API Docs",
  customCss: `.swagger-ui .topbar { background: #0f172a; } .swagger-ui .topbar-wrapper img { content: url('data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 30%22><text y=%2225%22 font-size=%2218%22 fill=%22%23ea580c%22 font-family=%22Arial%22 font-weight=%22bold%22>🍜 Teyvat</text></svg>'); width: 120px; }`,
  swaggerOptions: { persistAuthorization: true }
}));

app.get("/", (req, res) => {
  res.send({
    service: "Teyvat Takeout REST API",
    status: "running",
    version: "1.0.0",
    docs: "/api/docs"
  });
});

// Start Express Listener
const server = app.listen(port, () => {
  logger.info(`Teyvat Takeout API Server running on port ${port}`, {
    environment: process.env.NODE_ENV || "development",
    port
  });
});

// -------------------------------------------------------------
// Graceful Shutdown Handlers (Zero-downtime K8s rolling updates)
// -------------------------------------------------------------
const handleShutdown = (signal) => {
  logger.info(`${signal} signal received. Initiating graceful shutdown...`);
  server.close(async () => {
    logger.info("HTTP server closed. Terminating database connections...");
    try {
      await mongoose.connection.close(false);
      if (redisClient && typeof redisClient.quit === "function") {
        await redisClient.quit().catch(() => {});
      }
      logger.info("MongoDB and Redis connections closed cleanly. Process exiting.");
      process.exit(0);
    } catch (err) {
      logger.error("Error closing MongoDB connection during shutdown", { error: err.message });
      process.exit(1);
    }
  });

  // Force close after 10 seconds timeout
  setTimeout(() => {
    logger.error("Forcefully shutting down after timeout expiration.");
    process.exit(1);
  }, 10000);
};

process.on("SIGTERM", () => handleShutdown("SIGTERM"));
process.on("SIGINT", () => handleShutdown("SIGINT"));

export default app;

