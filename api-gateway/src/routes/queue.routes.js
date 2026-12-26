import { Router } from "express";
import { AsyncHandler } from "../utils/async-handler.js";
import { ApiError } from "../utils/api-error.js";
import { ApiResponse } from "../utils/api-response.js";
import { requireRole, verifyJWT } from "../middlewares/auth.middleware.js";
import {
  admitFromWaitingRoom,
  getWaitingRoomStatus,
  joinWaitingRoom,
} from "../services/fast-engine.service.js";

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const router = Router();
router.use(verifyJWT);

router.post("/:productId/join", AsyncHandler(async (req, res) => {
  const { productId } = req.params;
  if (!SAFE_ID.test(productId)) throw new ApiError(400, "Invalid productId");
  const data = await joinWaitingRoom(productId, String(req.user.sub || req.user._id));
  return res.status(200).json(new ApiResponse(200, data, "Waiting room updated"));
}));

router.get("/:productId/status", AsyncHandler(async (req, res) => {
  const { productId } = req.params;
  if (!SAFE_ID.test(productId)) throw new ApiError(400, "Invalid productId");
  const data = await getWaitingRoomStatus(productId, String(req.user.sub || req.user._id));
  return res.status(200).json(new ApiResponse(200, data, "Waiting room status"));
}));

router.post("/:productId/admit", requireRole("admin"), AsyncHandler(async (req, res) => {
  const { productId } = req.params;
  if (!SAFE_ID.test(productId)) throw new ApiError(400, "Invalid productId");
  const count = Math.min(1000, Math.max(1, Math.floor(Number(req.body?.count) || 50)));
  const ttlSec = Math.min(600, Math.max(10, Math.floor(Number(req.body?.passTtlSeconds) || 120)));
  const data = await admitFromWaitingRoom(productId, count, ttlSec);
  return res.status(200).json(new ApiResponse(200, data, "Users admitted from waiting room"));
}));

export default router;
