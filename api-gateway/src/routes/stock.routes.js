import { Router } from "express";
import {
  getCurrentStockProxy,
  getSaleScheduleHandler,
  initializeStockProxy,
  reconcileStockProxy,
  setSaleScheduleHandler,
} from "../controllers/stock.controllers.js";
import { requireRole, verifyJWT } from "../middlewares/auth.middleware.js";

const router = Router();
router.use(verifyJWT);
router.put("/products/:productId", requireRole("admin"), initializeStockProxy);
router.post("/products/:productId/reconcile", requireRole("admin"), reconcileStockProxy);
router.put("/products/:productId/sale", requireRole("admin"), setSaleScheduleHandler);
router.get("/products/:productId/sale", getSaleScheduleHandler);
router.get("/products/:productId", getCurrentStockProxy);

export default router;
