import cashTransferSlipService from "../services/cashTransferSlip.service.js";
import ApiResponse from "../../../../../utils/ApiResponse.js";
import asyncHandler from "../../../../../utils/asyncHandler.js";

const buildRequestContext = (req) => ({
  workLevel: req.workLevel || req.headers["x-work-level"] || null,
  branchId: req.headers["x-branch-id"] || req.branchId || null,
});

const resolveOptionalBranchFilter = (req) => {
  const raw =
    req.query.branchId !== undefined
      ? req.query.branchId
      : req.headers["x-branch-id"] || req.branchId || null;
  if (!raw || raw === "all" || raw === "undefined" || raw === "null") {
    return null;
  }
  return raw;
};

export const createCashTransferSlip = asyncHandler(async (req, res) => {
  const { workspaceId, companyId, user } = req;
  const reqContext = buildRequestContext(req);
  const payload = {
    ...req.body,
    fromBranchId: req.body.fromBranchId || reqContext.branchId || null,
  };

  const slip = await cashTransferSlipService.createCashTransferSlip(
    workspaceId,
    companyId,
    user._id,
    payload,
    reqContext,
  );
  return res
    .status(201)
    .json(new ApiResponse(201, "Cash transfer slip created successfully", slip));
});

export const getCashTransferSlips = asyncHandler(async (req, res) => {
  const { workspaceId, companyId } = req;
  const reqContext = buildRequestContext(req);
  const branchId = resolveOptionalBranchFilter(req);

  const query = {
    ...req.query,
    branchId: branchId || undefined,
  };

  const result = await cashTransferSlipService.getCashTransferSlips(
    workspaceId,
    companyId,
    query,
    reqContext,
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Cash transfer slips retrieved successfully", result));
});

export const getCashTransferSlipById = asyncHandler(async (req, res) => {
  const { workspaceId, companyId, user } = req;
  const { slipId } = req.params;
  const slip = await cashTransferSlipService.getCashTransferSlipById(
    slipId,
    companyId,
    workspaceId,
    buildRequestContext(req),
    user._id,
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Cash transfer slip retrieved successfully", slip));
});

export const confirmCashTransferSlipReceipt = asyncHandler(async (req, res) => {
  const { workspaceId, companyId, user } = req;
  const { slipId } = req.params;
  const slip = await cashTransferSlipService.confirmCashTransferSlipReceipt(
    slipId,
    workspaceId,
    companyId,
    user._id,
    req.body,
    buildRequestContext(req),
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Cash transfer slip received into shift cash successfully", slip));
});

export const rejectCashTransferSlip = asyncHandler(async (req, res) => {
  const { workspaceId, companyId, user } = req;
  const { slipId } = req.params;
  const slip = await cashTransferSlipService.rejectCashTransferSlip(
    slipId,
    workspaceId,
    companyId,
    user._id,
    req.body,
    buildRequestContext(req),
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Cash transfer slip rejected and returned to sender", slip));
});

export const cancelCashTransferSlip = asyncHandler(async (req, res) => {
  const { workspaceId, companyId, user } = req;
  const { slipId } = req.params;
  const slip = await cashTransferSlipService.cancelCashTransferSlip(
    slipId,
    workspaceId,
    companyId,
    user._id,
    req.body,
    buildRequestContext(req),
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Cash transfer slip cancelled successfully", slip));
});

export const getPendingIncoming = asyncHandler(async (req, res) => {
  const { workspaceId, companyId } = req;
  const branchId = resolveOptionalBranchFilter(req);
  const result = await cashTransferSlipService.getPendingIncomingForBranch(
    workspaceId,
    companyId,
    branchId,
    buildRequestContext(req),
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Pending incoming cash transfer slips retrieved successfully", result));
});

export const getCashInTransit = asyncHandler(async (req, res) => {
  const { workspaceId, companyId } = req;
  const branchId = resolveOptionalBranchFilter(req);
  const result = await cashTransferSlipService.getCashInTransitSlips(
    workspaceId,
    companyId,
    { ...req.query, branchId: branchId || undefined },
    buildRequestContext(req),
  );
  return res
    .status(200)
    .json(new ApiResponse(200, "Branch cash in transit retrieved successfully", result));
});
