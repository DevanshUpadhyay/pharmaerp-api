import asyncHandler from "../../../utils/asyncHandler.js";
import ApiResponse from "../../../utils/ApiResponse.js";
import interCompanyService from "../services/interCompany.service.js";

export const lookupPartner = asyncHandler(async (req, res) => {
  const result = await interCompanyService.lookupPartner({
    currentCompanyId: req.companyId,
    phone: req.query.phone,
    gstin: req.query.gstin,
  });

  return res
    .status(200)
    .json(new ApiResponse(200, "Inter-company lookup completed", result));
});

export const getConnectionRequests = asyncHandler(async (req, res) => {
  const result = await interCompanyService.getConnectionRequests({
    companyId: req.companyId,
  });

  return res
    .status(200)
    .json(
      new ApiResponse(200, "Inter-company requests fetched successfully", result)
    );
});

export const sendConnectionRequest = asyncHandler(async (req, res) => {
  const result = await interCompanyService.sendConnectionRequest({
    workspaceId: req.workspaceId,
    companyId: req.companyId,
    userId: req.user._id,
    targetCompanyId: req.body.targetCompanyId,
    phone: req.body.phone,
    gstin: req.body.gstin,
    note: req.body.note,
  });

  return res
    .status(200)
    .json(new ApiResponse(200, "Inter-company connection request processed", result));
});

export const respondToConnectionRequest = asyncHandler(async (req, res) => {
  const result = await interCompanyService.respondToConnectionRequest({
    requestId: req.params.requestId,
    companyId: req.companyId,
    userId: req.user._id,
    action: req.body.action,
  });

  return res
    .status(200)
    .json(new ApiResponse(200, "Inter-company connection response saved", result));
});

