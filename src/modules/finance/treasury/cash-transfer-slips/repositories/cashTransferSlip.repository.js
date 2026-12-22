import mongoose from "mongoose";
import CashTransferSlip from "../models/cashTransferSlip.model.js";
import {
  CASH_TRANSFER_SLIP_NUMBER_PREFIX,
  CASH_TRANSFER_SLIP_STATUS,
} from "../constants/cashTransferSlip.constant.js";
import sequenceCounterService from "../../../shared/sequenceCounter.service.js";
import { getISTParts } from "../../../../../utils/istDate.js";

const POPULATE_COMPANY = [{ path: "companyId", select: "name legalName" }];

const POPULATE_BRANCHES = [
  { path: "fromBranchId", select: "name code branchCode" },
  { path: "toBranchId", select: "name code branchCode" },
];

const POPULATE_SHIFT_DAY = [
  { path: "toShiftId", select: "shiftNo shiftName status openedAt closedAt" },
  { path: "toBusinessDayId", select: "businessDayNo businessDate status" },
];

const POPULATE_JOURNALS = [
  { path: "dispatchJournalVoucherId", select: "voucherNumber voucherDate voucherType status" },
  { path: "dispatchCashTransactionId", select: "transactionNumber amount cashPartition transactionType direction settlementStatus status" },
  { path: "reversalJournalVoucherId", select: "voucherNumber voucherDate voucherType status" },
  { path: "reversalCashTransactionId", select: "transactionNumber amount cashPartition transactionType direction settlementStatus status" },
  { path: "receiptJournalVoucherId", select: "voucherNumber voucherDate voucherType status" },
  { path: "receiptCashTransactionId", select: "transactionNumber amount cashPartition transactionType direction settlementStatus shiftId status" },
];

const POPULATE_USERS = [
  { path: "createdBy", select: "name fullName email" },
  { path: "receivedBy", select: "name fullName email" },
  { path: "rejectedBy", select: "name fullName email" },
  { path: "cancelledBy", select: "name fullName email" },
];

const buildPopulate = () => [
  ...POPULATE_COMPANY,
  ...POPULATE_BRANCHES,
  ...POPULATE_SHIFT_DAY,
  ...POPULATE_JOURNALS,
  ...POPULATE_USERS,
];

const findSlipByIdCompanyAndWorkspace = async (
  id,
  companyId,
  workspaceId,
  options = {},
) => {
  if (
    !mongoose.Types.ObjectId.isValid(id) ||
    !mongoose.Types.ObjectId.isValid(companyId) ||
    !mongoose.Types.ObjectId.isValid(workspaceId)
  ) {
    return null;
  }

  let q = CashTransferSlip.findOne({
    _id: id,
    companyId,
    workspaceId,
    isDeleted: false,
  }).populate(buildPopulate());

  if (options.session) q = q.session(options.session);
  return q;
};

const findByIdempotencyKey = async (
  companyId,
  workspaceId,
  idempotencyKey,
  options = {},
) => {
  if (!idempotencyKey) return null;
  let q = CashTransferSlip.findOne({
    companyId,
    workspaceId,
    idempotencyKey: String(idempotencyKey).trim(),
    isDeleted: false,
  }).populate(buildPopulate());

  if (options.session) q = q.session(options.session);
  return q;
};

const createSlip = async (payload, options = {}) => {
  const [slip] = await CashTransferSlip.create([payload], {
    session: options.session || null,
  });
  return slip;
};

const claimPreparedSlip = async (
  id,
  companyId,
  workspaceId,
  updateFields,
  options = {},
) => {
  return CashTransferSlip.findOneAndUpdate(
    {
      _id: id,
      companyId,
      workspaceId,
      status: CASH_TRANSFER_SLIP_STATUS.PREPARED,
      isDeleted: false,
    },
    { $set: updateFields },
    {
      new: true,
      session: options.session || null,
    },
  );
};

const buildFilterQuery = (workspaceId, companyId, filters = {}) => {
  const query = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    companyId: new mongoose.Types.ObjectId(companyId),
    isDeleted: false,
  };

  if (filters.status && filters.status !== "all") {
    query.status = String(filters.status).toUpperCase();
  }

  if (filters.fromBranchId && mongoose.Types.ObjectId.isValid(filters.fromBranchId)) {
    query.fromBranchId = new mongoose.Types.ObjectId(filters.fromBranchId);
  }
  if (filters.toBranchId && mongoose.Types.ObjectId.isValid(filters.toBranchId)) {
    query.toBranchId = new mongoose.Types.ObjectId(filters.toBranchId);
  }

  if (filters.branchId && filters.branchId !== "all" && mongoose.Types.ObjectId.isValid(filters.branchId)) {
    const bObjId = new mongoose.Types.ObjectId(filters.branchId);
    const direction = String(filters.direction || "all").toLowerCase();
    if (direction === "incoming") {
      query.toBranchId = bObjId;
    } else if (direction === "outgoing") {
      query.fromBranchId = bObjId;
    } else {
      query.$or = [{ fromBranchId: bObjId }, { toBranchId: bObjId }];
    }
  }

  if (filters.startDate || filters.endDate) {
    query.slipDate = {};
    if (filters.startDate) query.slipDate.$gte = new Date(filters.startDate);
    if (filters.endDate) query.slipDate.$lte = new Date(filters.endDate);
  }

  if (filters.search && String(filters.search).trim()) {
    const escaped = String(filters.search)
      .trim()
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const searchRegex = new RegExp(escaped, "i");
    const searchCondition = [
      { slipNumber: searchRegex },
      { carrierName: searchRegex },
      { bagSealReference: searchRegex },
      { narration: searchRegex },
    ];
    if (query.$or) {
      query.$and = [{ $or: query.$or }, { $or: searchCondition }];
      delete query.$or;
    } else {
      query.$or = searchCondition;
    }
  }

  return query;
};

const getSlips = async (workspaceId, companyId, filters = {}, options = {}) => {
  const query = buildFilterQuery(workspaceId, companyId, filters);
  const sort = options.sort || { slipDate: -1, createdAt: -1 };

  // Summary across matching branch/date scope (ignoring status filter so KPI cards stay rich)
  const summaryFilters = { ...filters };
  delete summaryFilters.status;
  const summaryMatch = buildFilterQuery(workspaceId, companyId, summaryFilters);

  const runSummaryAgg = () => {
    const agg = CashTransferSlip.aggregate([
      { $match: summaryMatch },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          amount: { $sum: "$amount" },
        },
      },
    ]);
    if (options.session) agg.session(options.session);
    return agg;
  };

  if (options.all === true) {
    const slips = await CashTransferSlip.find(query)
      .populate(buildPopulate())
      .sort(sort)
      .session(options.session || null);
    const aggRows = await runSummaryAgg();
    return { slips, total: slips.length, summary: formatSummaryRows(aggRows) };
  }

  const page = Math.max(1, parseInt(options.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(options.limit, 10) || 20));
  const skip = (page - 1) * limit;

  const slips = await CashTransferSlip.find(query)
    .populate(buildPopulate())
    .sort(sort)
    .skip(skip)
    .limit(limit)
    .session(options.session || null);

  const total = await CashTransferSlip.countDocuments(query).session(
    options.session || null,
  );
  const aggRows = await runSummaryAgg();

  return {
    slips,
    total,
    page,
    limit,
    summary: formatSummaryRows(aggRows),
  };
};

const formatSummaryRows = (rows = []) => {
  const out = {
    totalCount: 0,
    totalAmount: 0,
    preparedCount: 0,
    preparedAmount: 0,
    receivedCount: 0,
    receivedAmount: 0,
    rejectedCount: 0,
    rejectedAmount: 0,
    cancelledCount: 0,
    cancelledAmount: 0,
    returnedCount: 0,
    returnedAmount: 0,
  };

  for (const r of rows || []) {
    const count = Number(r.count) || 0;
    const amount = Math.round((Number(r.amount) || 0) * 100) / 100;
    out.totalCount += count;
    out.totalAmount = Math.round((out.totalAmount + amount) * 100) / 100;

    if (r._id === CASH_TRANSFER_SLIP_STATUS.PREPARED) {
      out.preparedCount = count;
      out.preparedAmount = amount;
    } else if (r._id === CASH_TRANSFER_SLIP_STATUS.RECEIVED) {
      out.receivedCount = count;
      out.receivedAmount = amount;
    } else if (r._id === CASH_TRANSFER_SLIP_STATUS.REJECTED) {
      out.rejectedCount = count;
      out.rejectedAmount = amount;
      out.returnedCount += count;
      out.returnedAmount = Math.round((out.returnedAmount + amount) * 100) / 100;
    } else if (r._id === CASH_TRANSFER_SLIP_STATUS.CANCELLED) {
      out.cancelledCount = count;
      out.cancelledAmount = amount;
      out.returnedCount += count;
      out.returnedAmount = Math.round((out.returnedAmount + amount) * 100) / 100;
    }
  }
  return out;
};

const getPendingIncomingSummary = async (workspaceId, companyId, branchId = null) => {
  const query = {
    workspaceId: new mongoose.Types.ObjectId(workspaceId),
    companyId: new mongoose.Types.ObjectId(companyId),
    status: CASH_TRANSFER_SLIP_STATUS.PREPARED,
    isDeleted: false,
  };
  if (branchId && branchId !== "all" && mongoose.Types.ObjectId.isValid(branchId)) {
    query.toBranchId = new mongoose.Types.ObjectId(branchId);
  }

  const slips = await CashTransferSlip.find(query)
    .populate(buildPopulate())
    .sort({ slipDate: -1, createdAt: -1 });

  const totalAmount = Math.round(
    slips.reduce((sum, s) => sum + (Number(s.amount) || 0), 0) * 100,
  ) / 100;

  return {
    count: slips.length,
    totalAmount,
    slips,
  };
};

const findReceivedSlipsForTarget = async ({
  workspaceId,
  companyId,
  toShiftId = null,
  toBusinessDayId = null,
} = {}) => {
  if (!toShiftId && !toBusinessDayId) return [];
  const query = {
    isDeleted: false,
    status: CASH_TRANSFER_SLIP_STATUS.RECEIVED,
  };
  if (workspaceId && mongoose.Types.ObjectId.isValid(workspaceId)) {
    query.workspaceId = new mongoose.Types.ObjectId(workspaceId);
  }
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    query.companyId = new mongoose.Types.ObjectId(companyId);
  }
  if (toShiftId && mongoose.Types.ObjectId.isValid(toShiftId)) {
    query.toShiftId = new mongoose.Types.ObjectId(toShiftId);
  }
  if (toBusinessDayId && mongoose.Types.ObjectId.isValid(toBusinessDayId)) {
    query.toBusinessDayId = new mongoose.Types.ObjectId(toBusinessDayId);
  }

  return CashTransferSlip.find(query)
    .populate([
      { path: "fromBranchId", select: "name code branchCode" },
      { path: "toBranchId", select: "name code branchCode" },
      { path: "toShiftId", select: "shiftNo shiftName status" },
      { path: "receivedBy", select: "name fullName email" },
      { path: "receiptCashTransactionId", select: "transactionNumber amount cashPartition settlementStatus status" },
      { path: "dispatchCashTransactionId", select: "transactionNumber amount cashPartition settlementStatus status" },
      { path: "receiptJournalVoucherId", select: "voucherNumber status" },
    ])
    .sort({ receivedAt: -1, createdAt: -1 })
    .lean();
};

const getNextSlipNumber = async (companyId, _workspaceId, options = {}) => {
  const year = getISTParts(new Date()).year;
  return sequenceCounterService.generateFormattedNumber(
    companyId,
    CASH_TRANSFER_SLIP_NUMBER_PREFIX,
    CASH_TRANSFER_SLIP_NUMBER_PREFIX,
    {
      year,
      padLength: 5,
      session: options.session || null,
    },
  );
};

export default {
  findSlipByIdCompanyAndWorkspace,
  findByIdempotencyKey,
  createSlip,
  claimPreparedSlip,
  getSlips,
  getPendingIncomingSummary,
  findReceivedSlipsForTarget,
  getNextSlipNumber,
};
