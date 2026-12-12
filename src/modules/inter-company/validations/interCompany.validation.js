import Joi from "joi";

const objectId = Joi.string()
  .trim()
  .pattern(/^[0-9a-fA-F]{24}$/)
  .messages({
    "string.pattern.base": "Invalid id",
  });

export const lookupInterCompanyQuerySchema = Joi.object({
  phone: Joi.string().trim().max(30).allow("", null).optional(),
  gstin: Joi.string().trim().max(20).allow("", null).optional(),
});

export const sendConnectionRequestSchema = Joi.object({
  targetCompanyId: objectId.allow(null, "").optional(),
  phone: Joi.string().trim().max(30).allow("", null).optional(),
  gstin: Joi.string().trim().max(20).allow("", null).optional(),
  note: Joi.string().trim().max(300).allow("", null).optional(),
});

export const respondConnectionRequestParamSchema = Joi.object({
  requestId: objectId.required(),
});

export const respondConnectionRequestSchema = Joi.object({
  action: Joi.string().trim().uppercase().valid("ACCEPT", "REJECT").required(),
});

