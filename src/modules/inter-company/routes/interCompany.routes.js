import { Router } from "express";
import authMiddleware from "../../../middlewares/auth.middleware.js";
import workspaceContextMiddleware from "../../../middlewares/workspaceContext.middleware.js";
import companyContextMiddleware from "../../../middlewares/companyContext.middleware.js";
import validate from "../../../middlewares/validate.middleware.js";
import {
  lookupPartner,
  getConnectionRequests,
  sendConnectionRequest,
  respondToConnectionRequest,
} from "../controllers/interCompany.controller.js";
import {
  lookupInterCompanyQuerySchema,
  sendConnectionRequestSchema,
  respondConnectionRequestParamSchema,
  respondConnectionRequestSchema,
} from "../validations/interCompany.validation.js";

const router = Router();

router.use(authMiddleware);
router.use(workspaceContextMiddleware);
router.use(companyContextMiddleware);

router.get("/lookup", validate(lookupInterCompanyQuerySchema, "query"), lookupPartner);
router.get("/requests", getConnectionRequests);
router.post("/requests", validate(sendConnectionRequestSchema), sendConnectionRequest);
router.post(
  "/requests/:requestId/respond",
  validate(respondConnectionRequestParamSchema, "params"),
  validate(respondConnectionRequestSchema),
  respondToConnectionRequest
);

export default router;

