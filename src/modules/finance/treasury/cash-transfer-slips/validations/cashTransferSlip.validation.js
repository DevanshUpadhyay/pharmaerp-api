import Joi from "joi";
import {
  CASH_TRANSFER_SLIP_STATUS,
  VALID_CASH_SLIP_DENOMINATIONS,
} from "../constants/cashTransferSlip.constant.js";

const objectId = Joi.string()
  .trim()
  .pattern(/^[0-9a-fA-F]{24}$/)
  .messages({
    "string.pattern.base": "Invalid ID format",
  });

const denominationLineSchema = Joi.object({
  denomination: Joi.number()
    .valid(...VALID_CASH_SLIP_DENOMINATIONS)
    .required()
    .messages({
      "any.required": "Denomination value is required",
      "any.only": `Denomination must be one of: ${VALID_CASH_SLIP_DENOMINATIONS.join(", ")}`,
    }),
  quantity: Joi.number().integer().min(0).required().messages({
    "any.required": "Quantity is required",
    "number.min": "Quantity cannot be negative",
  }),
});

export const createCashTransferSlipSchema = Joi.object({
  slipDate: Joi.date().required().messages({
    "any.required": "Slip date is required",
    "date.base": "Slip date must be a valid date",
  }),

  fromBranchId: objectId.optional().allow(null, ""),

  toBranchId: objectId.required().messages({
    "any.required": "Destination branch ID is required",
  }),

  amount: Joi.number().min(0.01).required().messages({
    "any.required": "Transfer amount is required",
    "number.min": "Transfer amount must be greater than zero",
    "number.base": "Transfer amount must be a number",
  }),

  denominations: Joi.array()
    .items(denominationLineSchema)
    .min(1)
    .required()
    .messages({
      "any.required": "Denomination breakdown is required for cash transfer slips",
      "array.min": "At least one denomination line is required",
      "array.base": "denominations must be an array",
    }),

  carrierName: Joi.string().trim().max(120).allow(null, "").optional(),
  bagSealReference: Joi.string().trim().max(100).allow(null, "").optional(),
  narration: Joi.string().trim().max(500).allow(null, "").optional(),
  idempotencyKey: Joi.string().trim().max(120).allow(null, "").optional(),
});

export const confirmReceiptSchema = Joi.object({
  receivedDenominations: Joi.array()
    .items(denominationLineSchema)
    .min(1)
    .optional(),
  receiptNote: Joi.string().trim().max(500).allow(null, "").optional(),
  shiftId: objectId.allow(null, "").optional(),
});

export const rejectCashTransferSlipSchema = Joi.object({
  reason: Joi.string().trim().min(2).max(500).required().messages({
    "any.required": "Rejection reason is required",
    "string.empty": "Rejection reason is required",
  }),
});

export const cancelCashTransferSlipSchema = Joi.object({
  reason: Joi.string().trim().max(500).allow(null, "").optional(),
});

export const slipIdParamSchema = Joi.object({
  slipId: objectId.required().messages({
    "any.required": "Slip ID parameter is required",
  }),
});

export const getCashTransferSlipsQuerySchema = Joi.object({
  search: Joi.string().trim().allow("").optional(),
  status: Joi.string()
    .valid("all", ...Object.values(CASH_TRANSFER_SLIP_STATUS))
    .optional(),
  branchId: Joi.string().trim().allow("all", "", null).optional(),
  fromBranchId: objectId.allow("", null).optional(),
  toBranchId: objectId.allow("", null).optional(),
  direction: Joi.string().valid("all", "incoming", "outgoing").default("all").optional(),
  startDate: Joi.date().optional(),
  endDate: Joi.date().optional(),
  page: Joi.number().integer().min(1).default(1).optional(),
  limit: Joi.number().integer().min(1).max(100).default(20).optional(),
  all: Joi.boolean().default(false).optional(),
});

export const getCashInTransitQuerySchema = Joi.object({
  branchId: Joi.string().trim().allow("all", "", null).optional(),
  page: Joi.number().integer().min(1).default(1).optional(),
  limit: Joi.number().integer().min(1).max(100).default(50).optional(),
});
