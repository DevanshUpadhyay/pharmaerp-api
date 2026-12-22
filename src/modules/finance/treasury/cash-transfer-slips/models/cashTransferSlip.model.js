import mongoose from "mongoose";
import { CASH_TRANSFER_SLIP_STATUS } from "../constants/cashTransferSlip.constant.js";

const denominationEntrySchema = new mongoose.Schema(
  {
    denomination: { type: Number, required: true, min: 1 },
    quantity: { type: Number, required: true, min: 0 },
    subtotal: { type: Number, required: true, min: 0 },
  },
  { _id: false },
);

/**
 * CashTransferSlip — Inter-branch physical cash transfer slip.
 *
 * Lifecycle:
 *   PREPARED  → Created at fromBranchId using strictly FROZEN reserve cash (no shift needed).
 *               Deducts fromBranch FROZEN denominations immediately.
 *               Step-1 CONTRA JV: DR SYS-BRANCH-CASH-TRANSIT / CR BCASH-<fromBranchLast8>
 *
 *   RECEIVED  → Confirmed at toBranchId strictly during an open today Shift into RUNNING cash.
 *               Adds toBranch RUNNING denominations, posts Step-2 CONTRA JV
 *               (DR SYS-COUNTER-CASH / CR SYS-BRANCH-CASH-TRANSIT), and creates a
 *               CashTransaction (CASH_TRANSFER_SLIP, PENDING_DAY_CLOSE) linked to Shift & BusinessDay.
 *
 *   REJECTED  → Rejected by destination branch while PREPARED; reverses Step-1 JV and restores
 *               exact denominations back to fromBranch FROZEN reserve.
 *
 *   CANCELLED → Cancelled by sending branch / HQ while PREPARED; reverses Step-1 JV and restores
 *               exact denominations back to fromBranch FROZEN reserve.
 */
const cashTransferSlipSchema = new mongoose.Schema(
  {
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Workspace",
      required: [true, "Workspace is required"],
      index: true,
    },

    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: [true, "Company is required"],
      index: true,
    },

    fromBranchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      required: [true, "Source branch is required"],
      index: true,
    },

    toBranchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      required: [true, "Destination branch is required"],
      index: true,
    },

    slipNumber: {
      type: String,
      required: [true, "Slip number is required"],
      trim: true,
    },

    slipDate: {
      type: Date,
      required: [true, "Slip date is required"],
      index: true,
    },

    amount: {
      type: Number,
      required: [true, "Transfer amount is required"],
      min: [0.01, "Transfer amount must be greater than zero"],
    },

    denominations: {
      type: [denominationEntrySchema],
      default: [],
    },

    receivedDenominations: {
      type: [denominationEntrySchema],
      default: [],
    },

    sourcePartition: {
      type: String,
      enum: ["frozen"],
      default: "frozen",
      immutable: true,
    },

    destinationPartition: {
      type: String,
      enum: ["running"],
      default: "running",
      immutable: true,
    },

    carrierName: {
      type: String,
      trim: true,
      default: null,
      maxlength: [120, "Carrier name cannot exceed 120 characters"],
    },

    bagSealReference: {
      type: String,
      trim: true,
      default: null,
      maxlength: [100, "Bag seal reference cannot exceed 100 characters"],
    },

    narration: {
      type: String,
      trim: true,
      default: null,
      maxlength: [500, "Narration cannot exceed 500 characters"],
    },

    status: {
      type: String,
      enum: Object.values(CASH_TRANSFER_SLIP_STATUS),
      default: CASH_TRANSFER_SLIP_STATUS.PREPARED,
      index: true,
    },

    dispatchJournalVoucherId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "JournalVoucher",
      default: null,
      index: true,
    },

    dispatchCashTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CashTransaction",
      default: null,
      index: true,
    },

    reversalJournalVoucherId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "JournalVoucher",
      default: null,
      index: true,
    },

    reversalCashTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CashTransaction",
      default: null,
      index: true,
    },

    receiptJournalVoucherId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "JournalVoucher",
      default: null,
      index: true,
    },

    receiptCashTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CashTransaction",
      default: null,
      index: true,
    },

    toShiftId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Shift",
      default: null,
      index: true,
    },

    toBusinessDayId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "BusinessDay",
      default: null,
      index: true,
    },

    receivedAt: {
      type: Date,
      default: null,
    },

    receivedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    receiptNote: {
      type: String,
      trim: true,
      default: null,
      maxlength: [500, "Receipt note cannot exceed 500 characters"],
    },

    rejectedAt: {
      type: Date,
      default: null,
    },

    rejectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    rejectionReason: {
      type: String,
      trim: true,
      default: null,
      maxlength: [500, "Rejection reason cannot exceed 500 characters"],
    },

    cancelledAt: {
      type: Date,
      default: null,
    },

    cancelledBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    cancellationReason: {
      type: String,
      trim: true,
      default: null,
      maxlength: [500, "Cancellation reason cannot exceed 500 characters"],
    },

    idempotencyKey: {
      type: String,
      trim: true,
      default: null,
    },

    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },

    deletedAt: {
      type: Date,
      default: null,
    },

    deletedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: [true, "Created by user is required"],
    },
  },
  {
    timestamps: true,
  },
);

cashTransferSlipSchema.methods.toSafeObject = function () {
  const obj = this.toObject();
  delete obj.__v;
  return obj;
};

cashTransferSlipSchema.index(
  { companyId: 1, slipNumber: 1 },
  {
    unique: true,
    partialFilterExpression: { isDeleted: false },
  },
);

cashTransferSlipSchema.index(
  { companyId: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: {
      isDeleted: false,
      idempotencyKey: { $type: "string" },
    },
  },
);

cashTransferSlipSchema.index({
  workspaceId: 1,
  companyId: 1,
  toBranchId: 1,
  status: 1,
  isDeleted: 1,
});

cashTransferSlipSchema.index({
  workspaceId: 1,
  companyId: 1,
  fromBranchId: 1,
  status: 1,
  isDeleted: 1,
});

cashTransferSlipSchema.index({
  workspaceId: 1,
  companyId: 1,
  slipDate: -1,
  isDeleted: 1,
});

const CashTransferSlip =
  mongoose.models.CashTransferSlip ||
  mongoose.model("CashTransferSlip", cashTransferSlipSchema);

export default CashTransferSlip;
