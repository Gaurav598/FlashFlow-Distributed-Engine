import { Router } from "express";
import {
  cancelOrderProxy,
  createFastOrderDirect,
  createOrderProxy,
  getOrderEventsProxy,
  getOrderProxy,
  getReconciliationProxy,
  listOrdersProxy,
  resetClusterProxy,
} from "../controllers/order.controllers.js";
import { requireRole, verifyJWT } from "../middlewares/auth.middleware.js";

const router = Router();
router.use(verifyJWT);
router.post("/", createOrderProxy);
router.post("/create", createOrderProxy);
router.post("/fast", createFastOrderDirect);
router.get("/", listOrdersProxy);
router.get("/events/stream", requireRole("admin"), getOrderEventsProxy);
router.post("/admin/reset", requireRole("admin"), resetClusterProxy);
router.get("/reconciliation/:productId", requireRole("admin"), getReconciliationProxy);
router.get("/:orderId", getOrderProxy);
router.post("/:orderId/cancel", cancelOrderProxy);

export default router;
