import { Router } from "express";
import authMiddleware from "../../../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../../../middlewares/companyContext.middleware.js";
import { requireMethodPermission } from "../../../../../middlewares/workAccess.middleware.js";
import { PERMISSIONS } from "../../../../core/access-control/constants/permission.constant.js";
import validate from "../../../../../middlewares/validate.middleware.js";

import {
  createCashTransferSlip,
  getCashTransferSlips,
  getCashTransferSlipById,
  confirmCashTransferSlipReceipt,
  rejectCashTransferSlip,
  cancelCashTransferSlip,
  getPendingIncoming,
  getCashInTransit,
} from "../controllers/cashTransferSlip.controller.js";

import {
  createCashTransferSlipSchema,
  confirmReceiptSchema,
  rejectCashTransferSlipSchema,
  cancelCashTransferSlipSchema,
  slipIdParamSchema,
  getCashTransferSlipsQuerySchema,
  getCashInTransitQuerySchema,
} from "../validations/cashTransferSlip.validation.js";

const router = Router();

router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);
router.use(
  requireMethodPermission({
    minLevel: "store",
    view: PERMISSIONS.CASH_TRANSFER_SLIP_VIEW,
    create: [PERMISSIONS.CASH_TRANSFER_SLIP_CREATE, PERMISSIONS.CASH_TRANSFER_SLIP_UPDATE],
    update: PERMISSIONS.CASH_TRANSFER_SLIP_UPDATE,
  }),
);

router.get(
  "/cash-in-transit",
  validate(getCashInTransitQuerySchema, "query"),
  getCashInTransit,
);

router.get("/pending-incoming", getPendingIncoming);

router.post("/", validate(createCashTransferSlipSchema), createCashTransferSlip);

router.get(
  "/",
  validate(getCashTransferSlipsQuerySchema, "query"),
  getCashTransferSlips,
);

router.get(
  "/:slipId",
  validate(slipIdParamSchema, "params"),
  getCashTransferSlipById,
);

router.post(
  "/:slipId/confirm-receipt",
  validate(slipIdParamSchema, "params"),
  validate(confirmReceiptSchema),
  confirmCashTransferSlipReceipt,
);

router.post(
  "/:slipId/reject",
  validate(slipIdParamSchema, "params"),
  validate(rejectCashTransferSlipSchema),
  rejectCashTransferSlip,
);

router.post(
  "/:slipId/cancel",
  validate(slipIdParamSchema, "params"),
  validate(cancelCashTransferSlipSchema),
  cancelCashTransferSlip,
);

export default router;
