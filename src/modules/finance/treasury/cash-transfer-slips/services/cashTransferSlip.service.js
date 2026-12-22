import mongoose from "mongoose";
import ApiError from "../../../../../utils/ApiError.js";
import Branch from "../../../../organization/branches/models/branch.model.js";
import { BRANCH_STATUS } from "../../../../organization/branches/constants/branch.constant.js";
import memberAccessService from "../../../../core/access-control/services/memberAccess.service.js";
import { assertActiveTodaySession } from "../../../../operations/shared/sessionGuard.js";
import cashTransferSlipRepository from "../repositories/cashTransferSlip.repository.js";
import CashTransferSlip from "../models/cashTransferSlip.model.js";
import {
  CASH_TRANSFER_SLIP_STATUS,
  BRANCH_CASH_IN_TRANSIT_ACCOUNT_CODE,
  BRANCH_CASH_IN_TRANSIT_ACCOUNT_NAME,
  BRANCH_CASH_IN_TRANSIT_GROUP_CODE,
  BRANCH_CASH_IN_TRANSIT_GROUP_NAME,
} from "../constants/cashTransferSlip.constant.js";
import branchCashRepository from "../../cash-management/branch-cash/repositories/branchCash.repository.js";
import branchCashService from "../../cash-management/branch-cash/services/branchCash.service.js";
import cashTransactionRepository from "../../cash-management/cash-transactions/repositories/cashTransaction.repository.js";
import CashTransaction from "../../cash-management/cash-transactions/models/cashTransaction.model.js";
import {
  CASH_TRANSACTION_TYPE,
  CASH_TRANSACTION_DIRECTION,
  CASH_TRANSACTION_STATUS,
  CASH_SETTLEMENT_STATUS,
  CASH_SOURCE_TYPE,
} from "../../cash-management/cash-transactions/constants/cashTransaction.constant.js";
import journalVoucherService from "../../../journal-vouchers/services/journalVoucher.service.js";
import journalCancellationService from "../../../journal-vouchers/services/journalCancellation.service.js";
import { VOUCHER_TYPE } from "../../../journal-vouchers/constants/voucherType.constant.js";
import { VOUCHER_STATUS } from "../../../journal-vouchers/constants/voucherStatus.constant.js";
import findOrCreateSystemAccount, {
  getCounterCashClearingAccount,
} from "../../shared/findOrCreateSystemAccount.js";

const round2 = (n) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;

const resolveSlipVoucherDate = (rawDate) => {
  if (!rawDate) return new Date();
  if (rawDate instanceof Date) return rawDate;
  const trimmed = String(rawDate).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const todayUtc = new Date().toISOString().slice(0, 10);
    if (trimmed === todayUtc) return new Date();
    const now = new Date();
    const [y, m, d] = trimmed.split("-").map(Number);
    return new Date(
      Date.UTC(
        y,
        m - 1,
        d,
        now.getUTCHours(),
        now.getUTCMinutes(),
        now.getUTCSeconds(),
        now.getUTCMilliseconds(),
      ),
    );
  }
  return new Date(rawDate);
};

const getBranchCashInTransitAccount = (workspaceId, companyId, userId, session = null) =>
  findOrCreateSystemAccount(
    workspaceId,
    companyId,
    userId,
    BRANCH_CASH_IN_TRANSIT_ACCOUNT_CODE,
    BRANCH_CASH_IN_TRANSIT_ACCOUNT_NAME,
    "ASSET",
    "CASH",
    BRANCH_CASH_IN_TRANSIT_GROUP_CODE,
    BRANCH_CASH_IN_TRANSIT_GROUP_NAME,
    session,
  );

const normalizeDenominations = (denominations = [], expectedAmount = null) => {
  const map = new Map();
  for (const d of Array.isArray(denominations) ? denominations : []) {
    const denom = Number(d?.denomination);
    const qty = Number(d?.quantity ?? d?.count ?? 0);
    if (!Number.isFinite(denom) || denom <= 0 || !Number.isInteger(qty) || qty < 0) {
      throw new ApiError(400, "Invalid currency denomination or quantity.");
    }
    if (qty > 0) {
      map.set(denom, (map.get(denom) || 0) + qty);
    }
  }

  const normalized = [...map.entries()]
    .map(([denomination, quantity]) => ({
      denomination,
      quantity,
      subtotal: denomination * quantity,
    }))
    .sort((a, b) => b.denomination - a.denomination);

  if (normalized.length === 0) {
    throw new ApiError(400, "At least one denomination note with quantity > 0 is required.");
  }

  const total = round2(normalized.reduce((s, d) => s + d.subtotal, 0));
  if (expectedAmount !== null && Math.abs(total - Number(expectedAmount)) > 0.01) {
    throw new ApiError(
      400,
      `Denomination sum (₹${total}) does not match declared amount (₹${Number(expectedAmount)}).`,
    );
  }
  return normalized;
};

const assertDenominationExactMatch = (expected = [], received = []) => {
  const expMap = new Map();
  for (const d of expected || []) {
    const qty = Number(d.quantity) || 0;
    if (qty > 0) expMap.set(Number(d.denomination), (expMap.get(Number(d.denomination)) || 0) + qty);
  }

  const recMap = new Map();
  for (const d of received || []) {
    const qty = Number(d.quantity) || 0;
    if (qty > 0) recMap.set(Number(d.denomination), (recMap.get(Number(d.denomination)) || 0) + qty);
  }

  const allDenoms = new Set([...expMap.keys(), ...recMap.keys()]);
  for (const denom of allDenoms) {
    const expQty = expMap.get(denom) || 0;
    const recQty = recMap.get(denom) || 0;
    if (expQty !== recQty) {
      throw new ApiError(
        400,
        `Counted ₹${denom} notes (${recQty}) do not match Cash Slip (${expQty}). Use Reject / Return Slip if physical cash differs.`,
      );
    }
  }
};

const extractRefId = (ref) => {
  if (!ref) return "";
  return ref._id ? String(ref._id) : String(ref);
};

const resolveStoreScopeAccess = async (
  workspaceId,
  userId,
  reqContext = {},
  action = "view",
  target = {},
) => {
  const workLevel = String(reqContext.workLevel || "").toLowerCase();
  if (workLevel !== "store") return null;

  const actorBranchId = reqContext.branchId ? extractRefId(reqContext.branchId) : null;
  if (!actorBranchId) {
    throw new ApiError(400, "Active branch context is required at Store level.");
  }

  const hasAccess = await memberAccessService.hasBranchAccess(
    workspaceId,
    userId,
    actorBranchId,
  );
  if (!hasAccess) {
    throw new ApiError(403, "You do not have access to this branch.");
  }

  const fromId = extractRefId(target.fromBranchId);
  const toId = extractRefId(target.toBranchId);

  if (action === "create" || action === "cancel") {
    if (!fromId || fromId !== actorBranchId) {
      throw new ApiError(
        403,
        "At Store level, you can only dispatch or cancel Cash Transfer Slips from your active store branch.",
      );
    }
  } else if (action === "confirm" || action === "reject") {
    if (!toId || toId !== actorBranchId) {
      throw new ApiError(
        403,
        "At Store level, only the destination store branch can confirm or reject an incoming Cash Transfer Slip.",
      );
    }
  } else if (action === "view" && (fromId || toId)) {
    if (fromId !== actorBranchId && toId !== actorBranchId) {
      throw new ApiError(403, "You can only view Cash Transfer Slips involving your active store branch.");
    }
  }

  return actorBranchId;
};

const createCashTransferSlip = async (
  workspaceId,
  companyId,
  userId,
  payload,
  reqContext = {},
) => {
  const {
    slipDate,
    fromBranchId: rawFromBranchId,
    toBranchId,
    amount,
    denominations,
    carrierName,
    bagSealReference,
    narration,
    idempotencyKey,
  } = payload;

  const fromBranchId =
    rawFromBranchId ||
    (String(reqContext.workLevel || "").toLowerCase() === "store" ? reqContext.branchId : null);

  if (!fromBranchId) {
    throw new ApiError(400, "Source branch ID is required.");
  }
  if (!toBranchId) {
    throw new ApiError(400, "Destination branch ID is required.");
  }
  if (String(fromBranchId) === String(toBranchId)) {
    throw new ApiError(400, "Source and destination branches must be different.");
  }

  await resolveStoreScopeAccess(workspaceId, userId, reqContext, "create", {
    fromBranchId,
  });

  const parsedAmount = round2(amount);
  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    throw new ApiError(400, "Transfer amount must be greater than zero.");
  }

  const processedDenoms = normalizeDenominations(denominations, parsedAmount);

  if (idempotencyKey) {
    const existing = await cashTransferSlipRepository.findByIdempotencyKey(
      companyId,
      workspaceId,
      idempotencyKey,
    );
    if (existing) {
      return existing.toSafeObject();
    }
  }

  const fromBranch = await Branch.findOne({
    _id: fromBranchId,
    companyId,
    workspaceId,
    isDeleted: false,
    status: BRANCH_STATUS.ACTIVE,
  });
  if (!fromBranch) {
    throw new ApiError(404, "Source branch not found or inactive.");
  }

  const toBranch = await Branch.findOne({
    _id: toBranchId,
    companyId,
    workspaceId,
    isDeleted: false,
    status: BRANCH_STATUS.ACTIVE,
  });
  if (!toBranch) {
    throw new ApiError(404, "Destination branch not found or inactive.");
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const fromBranchCash = await branchCashRepository.findByBranchId(
      fromBranchId,
      companyId,
      { session },
    );
    if (!fromBranchCash || !fromBranchCash.ledgerAccountId) {
      throw new ApiError(
        400,
        `Branch cash not initialized for source branch (${fromBranch.name}).`,
      );
    }

    await branchCashService.initializeBranchCash(
      workspaceId,
      companyId,
      userId,
      toBranchId,
      toBranch.name,
      { session },
    );

    // Strictly deduct from Source Branch FROZEN reserve (NO shift or BusinessDay gate)
    await branchCashService.deductFromFrozen(
      fromBranchId,
      companyId,
      userId,
      parsedAmount,
      processedDenoms,
      { session },
    );

    const transitAccount = await getBranchCashInTransitAccount(
      workspaceId,
      companyId,
      userId,
      session,
    );

    const slipNumber = await cashTransferSlipRepository.getNextSlipNumber(
      companyId,
      workspaceId,
      { session },
    );

    await branchCashRepository.pushFrozenLedgerEntry(
      fromBranchId,
      companyId,
      {
        action: "transfer_out",
        amount: parsedAmount,
        note: `Cash Transfer Slip ${slipNumber} dispatched to ${toBranch.name}${carrierName ? ` (Carrier: ${carrierName})` : ""}`,
        userId,
        date: new Date(),
      },
      { session },
    );

    const voucherNarration =
      narration ||
      `Cash Transfer Slip ${slipNumber}: ${fromBranch.name} (Reserve) → ${toBranch.name} (In Transit)`;

    const dispatchVoucher = await journalVoucherService.createJournalVoucher(
      workspaceId,
      companyId,
      userId,
      {
        voucherDate: resolveSlipVoucherDate(slipDate),
        voucherType: VOUCHER_TYPE.CONTRA,
        referenceNumber: slipNumber,
        narration: voucherNarration,
        status: VOUCHER_STATUS.POSTED,
        lines: [
          {
            accountId: transitAccount._id,
            debit: parsedAmount,
            credit: 0,
            narration: voucherNarration,
          },
          {
            accountId: fromBranchCash.ledgerAccountId,
            debit: 0,
            credit: parsedAmount,
            narration: voucherNarration,
          },
        ],
      },
      { session },
    );

    const dispatchNow = new Date();
    const slip = await cashTransferSlipRepository.createSlip(
      {
        workspaceId,
        companyId,
        fromBranchId,
        toBranchId,
        slipNumber,
        slipDate: new Date(slipDate),
        amount: parsedAmount,
        denominations: processedDenoms,
        sourcePartition: "frozen",
        destinationPartition: "running",
        carrierName: carrierName ? String(carrierName).trim() : null,
        bagSealReference: bagSealReference ? String(bagSealReference).trim() : null,
        narration: narration ? String(narration).trim() : null,
        status: CASH_TRANSFER_SLIP_STATUS.PREPARED,
        dispatchJournalVoucherId: dispatchVoucher._id,
        idempotencyKey: idempotencyKey ? String(idempotencyKey).trim() : null,
        createdBy: userId,
      },
      { session },
    );

    const dispatchTxNo = await cashTransactionRepository.getNextTransactionNumber(
      companyId,
      workspaceId,
      { session },
    );

    const [dispatchCashTx] = await CashTransaction.create(
      [
        {
          workspaceId,
          companyId,
          branchId: fromBranchId,
          transactionNumber: dispatchTxNo,
          transactionDate: dispatchNow,
          cashPartition: "frozen",
          sourceType: CASH_SOURCE_TYPE.CASH_TRANSFER_SLIP,
          sourceId: slip._id,
          transactionType: CASH_TRANSACTION_TYPE.CASH_OUT,
          direction: CASH_TRANSACTION_DIRECTION.DEBIT,
          amount: parsedAmount,
          referenceNumber: slip.slipNumber,
          narration: voucherNarration,
          counterpartyAccountId: transitAccount._id,
          cashLedgerAccountId: fromBranchCash.ledgerAccountId,
          settlementStatus: CASH_SETTLEMENT_STATUS.DIRECT,
          shiftId: null,
          businessDayId: null,
          denominations: processedDenoms,
          journalVoucherId: dispatchVoucher._id,
          status: CASH_TRANSACTION_STATUS.POSTED,
          postedAt: dispatchNow,
          postedBy: userId,
          createdBy: userId,
        },
      ],
      { session },
    );

    await CashTransferSlip.updateOne(
      { _id: slip._id },
      { $set: { dispatchCashTransactionId: dispatchCashTx._id } },
      { session },
    );

    await session.commitTransaction();
    session.endSession();

    return getCashTransferSlipById(slip._id, companyId, workspaceId);
  } catch (error) {
    await session.abortTransaction();
    session.endSession();
    throw error;
  }
};

const confirmCashTransferSlipReceipt = async (
  slipId,
  workspaceId,
  companyId,
  userId,
  payload = {},
  reqContext = {},
) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const slip = await cashTransferSlipRepository.findSlipByIdCompanyAndWorkspace(
      slipId,
      companyId,
      workspaceId,
      { session },
    );
    if (!slip) {
      throw new ApiError(404, "Cash Transfer Slip not found.");
    }
    if (slip.status !== CASH_TRANSFER_SLIP_STATUS.PREPARED) {
      throw new ApiError(
        409,
        `Cash Transfer Slip is already '${slip.status}' and cannot be confirmed again.`,
      );
    }

    await resolveStoreScopeAccess(workspaceId, userId, reqContext, "confirm", slip);

    // STRICT RECEIVING GATE: Destination branch MUST have an active open today Shift & BusinessDay
    const { businessDay: activeDay, shift: openShift } = await assertActiveTodaySession({
      branchId: slip.toBranchId?._id || slip.toBranchId,
      shiftId: payload.shiftId || null,
      companyId,
      session,
      operationLabel: "confirm incoming cash transfer slip",
      requireShift: true,
      requireBusinessDay: true,
    });

    const verifiedDenoms =
      Array.isArray(payload.receivedDenominations) && payload.receivedDenominations.length > 0
        ? normalizeDenominations(payload.receivedDenominations, slip.amount)
        : normalizeDenominations(slip.denominations, slip.amount);

    assertDenominationExactMatch(slip.denominations, verifiedDenoms);

    const now = new Date();
    const claimed = await cashTransferSlipRepository.claimPreparedSlip(
      slipId,
      companyId,
      workspaceId,
      {
        status: CASH_TRANSFER_SLIP_STATUS.RECEIVED,
        receivedDenominations: verifiedDenoms,
        toShiftId: openShift._id,
        toBusinessDayId: activeDay._id,
        receivedAt: now,
        receivedBy: userId,
        receiptNote: payload.receiptNote ? String(payload.receiptNote).trim() : null,
      },
      { session },
    );

    if (!claimed) {
      throw new ApiError(
        409,
        "Cash Transfer Slip was already processed on another device.",
      );
    }

    const toBranchId = slip.toBranchId?._id || slip.toBranchId;
    const fromBranchName = slip.fromBranchId?.name || "Source Branch";
    const toBranchName = slip.toBranchId?.name || "Destination Branch";

    // Strictly credit Destination Branch RUNNING counter drawer
    await branchCashRepository.addRunningDenominations(
      toBranchId,
      companyId,
      verifiedDenoms,
      userId,
      { session },
    );

    const transitAccount = await getBranchCashInTransitAccount(
      workspaceId,
      companyId,
      userId,
      session,
    );
    const counterCashAccount = await getCounterCashClearingAccount(
      workspaceId,
      companyId,
      userId,
      session,
    );

    const receiptNarration =
      payload.receiptNote ||
      `Cash Transfer Slip ${slip.slipNumber} received from ${fromBranchName} into ${toBranchName} Shift #${openShift.shiftNo || "Active"}`;

    const receiptVoucher = await journalVoucherService.createJournalVoucher(
      workspaceId,
      companyId,
      userId,
      {
        voucherDate: now,
        voucherType: VOUCHER_TYPE.CONTRA,
        referenceNumber: slip.slipNumber,
        narration: receiptNarration,
        status: VOUCHER_STATUS.POSTED,
        lines: [
          {
            accountId: counterCashAccount._id,
            debit: slip.amount,
            credit: 0,
            narration: receiptNarration,
          },
          {
            accountId: transitAccount._id,
            debit: 0,
            credit: slip.amount,
            narration: receiptNarration,
          },
        ],
      },
      { session },
    );

    const txNo = await cashTransactionRepository.getNextTransactionNumber(
      companyId,
      workspaceId,
      { session },
    );

    const [cashTx] = await CashTransaction.create(
      [
        {
          workspaceId,
          companyId,
          branchId: toBranchId,
          transactionNumber: txNo,
          transactionDate: now,
          cashPartition: "running",
          sourceType: CASH_SOURCE_TYPE.CASH_TRANSFER_SLIP,
          sourceId: slip._id,
          transactionType: CASH_TRANSACTION_TYPE.CASH_IN,
          direction: CASH_TRANSACTION_DIRECTION.CREDIT,
          amount: slip.amount,
          referenceNumber: slip.slipNumber,
          narration: receiptNarration,
          counterpartyAccountId: transitAccount._id,
          cashLedgerAccountId: counterCashAccount._id,
          settlementStatus: CASH_SETTLEMENT_STATUS.PENDING_DAY_CLOSE,
          shiftId: openShift._id,
          businessDayId: activeDay._id,
          denominations: verifiedDenoms,
          journalVoucherId: receiptVoucher._id,
          status: CASH_TRANSACTION_STATUS.POSTED,
          postedAt: now,
          postedBy: userId,
          createdBy: userId,
        },
      ],
      { session },
    );

    await CashTransferSlip.updateOne(
      { _id: slip._id },
      {
        $set: {
          receiptJournalVoucherId: receiptVoucher._id,
          receiptCashTransactionId: cashTx._id,
        },
      },
      { session },
    );

    await session.commitTransaction();
    session.endSession();

    return getCashTransferSlipById(slip._id, companyId, workspaceId);
  } catch (error) {
    await session.abortTransaction();
    session.endSession();
    throw error;
  }
};

const reversePreparedSlipToFrozen = async (
  slipId,
  workspaceId,
  companyId,
  userId,
  mode,
  reason,
  reqContext = {},
) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const slip = await cashTransferSlipRepository.findSlipByIdCompanyAndWorkspace(
      slipId,
      companyId,
      workspaceId,
      { session },
    );
    if (!slip) {
      throw new ApiError(404, "Cash Transfer Slip not found.");
    }
    if (slip.status === CASH_TRANSFER_SLIP_STATUS.RECEIVED) {
      throw new ApiError(
        400,
        "Cannot cancel or reject a Cash Transfer Slip that has already been received into a branch shift.",
      );
    }
    if (slip.status !== CASH_TRANSFER_SLIP_STATUS.PREPARED) {
      throw new ApiError(
        409,
        `Cash Transfer Slip is already '${slip.status}'.`,
      );
    }

    await resolveStoreScopeAccess(
      workspaceId,
      userId,
      reqContext,
      mode === "REJECT" ? "reject" : "cancel",
      slip,
    );

    const now = new Date();
    const updateFields =
      mode === "REJECT"
        ? {
            status: CASH_TRANSFER_SLIP_STATUS.REJECTED,
            rejectedAt: now,
            rejectedBy: userId,
            rejectionReason: reason || null,
          }
        : {
            status: CASH_TRANSFER_SLIP_STATUS.CANCELLED,
            cancelledAt: now,
            cancelledBy: userId,
            cancellationReason: reason || null,
          };

    const claimed = await cashTransferSlipRepository.claimPreparedSlip(
      slipId,
      companyId,
      workspaceId,
      updateFields,
      { session },
    );
    if (!claimed) {
      throw new ApiError(
        409,
        "Cash Transfer Slip was already processed on another device.",
      );
    }

    let reversalJvId = null;
    if (slip.dispatchJournalVoucherId) {
      const dispatchJvId = slip.dispatchJournalVoucherId?._id || slip.dispatchJournalVoucherId;
      const cancelResult = await journalCancellationService.cancelJournalVoucher(
        dispatchJvId,
        companyId,
        workspaceId,
        userId,
        {
          session,
          reason:
            reason ||
            `Cash Transfer Slip ${slip.slipNumber} ${mode === "REJECT" ? "rejected by receiver" : "cancelled"}`,
        },
      );
      reversalJvId = cancelResult?.reversalVoucherId || dispatchJvId;
    }

    const fromBranchId = slip.fromBranchId?._id || slip.fromBranchId;
    const fromBranchName = slip.fromBranchId?.name || "Sender Branch";
    await branchCashRepository.addFrozenDenominations(
      fromBranchId,
      companyId,
      slip.denominations,
      userId,
      { session },
    );

    const returnNarration = `Cash Transfer Slip ${slip.slipNumber} ${
      mode === "REJECT" ? "rejected & returned" : "cancelled & returned"
    } to ${fromBranchName} Frozen Vault${reason ? `: ${reason}` : ""}`;

    await branchCashRepository.pushFrozenLedgerEntry(
      fromBranchId,
      companyId,
      {
        action: mode === "REJECT" ? "transfer_rejected" : "transfer_cancelled",
        amount: slip.amount,
        note: returnNarration,
        userId,
        date: now,
      },
      { session },
    );

    const [fromBranchCash, transitAccount, returnTxNo] = await Promise.all([
      branchCashRepository.findByBranchId(fromBranchId, companyId, { session }),
      getBranchCashInTransitAccount(workspaceId, companyId, userId, session),
      cashTransactionRepository.getNextTransactionNumber(companyId, workspaceId, {
        session,
      }),
    ]);

    const [reversalCashTx] = await CashTransaction.create(
      [
        {
          workspaceId,
          companyId,
          branchId: fromBranchId,
          transactionNumber: returnTxNo,
          transactionDate: now,
          cashPartition: "frozen",
          sourceType: CASH_SOURCE_TYPE.CASH_TRANSFER_SLIP,
          sourceId: slip._id,
          transactionType: CASH_TRANSACTION_TYPE.CASH_IN,
          direction: CASH_TRANSACTION_DIRECTION.CREDIT,
          amount: slip.amount,
          referenceNumber: slip.slipNumber,
          narration: returnNarration,
          counterpartyAccountId: transitAccount._id,
          cashLedgerAccountId: fromBranchCash?.ledgerAccountId || transitAccount._id,
          settlementStatus: CASH_SETTLEMENT_STATUS.DIRECT,
          shiftId: null,
          businessDayId: null,
          denominations: slip.denominations,
          journalVoucherId: reversalJvId,
          status: CASH_TRANSACTION_STATUS.POSTED,
          postedAt: now,
          postedBy: userId,
          createdBy: userId,
        },
      ],
      { session },
    );

    await CashTransferSlip.updateOne(
      { _id: slip._id },
      {
        $set: {
          reversalCashTransactionId: reversalCashTx._id,
          ...(reversalJvId ? { reversalJournalVoucherId: reversalJvId } : {}),
        },
      },
      { session },
    );

    await session.commitTransaction();
    session.endSession();

    return getCashTransferSlipById(slip._id, companyId, workspaceId);
  } catch (error) {
    await session.abortTransaction();
    session.endSession();
    throw error;
  }
};

const rejectCashTransferSlip = (
  slipId,
  workspaceId,
  companyId,
  userId,
  payload = {},
  reqContext = {},
) =>
  reversePreparedSlipToFrozen(
    slipId,
    workspaceId,
    companyId,
    userId,
    "REJECT",
    payload.reason,
    reqContext,
  );

const cancelCashTransferSlip = (
  slipId,
  workspaceId,
  companyId,
  userId,
  payload = {},
  reqContext = {},
) =>
  reversePreparedSlipToFrozen(
    slipId,
    workspaceId,
    companyId,
    userId,
    "CANCEL",
    payload.reason,
    reqContext,
  );

const getCashTransferSlips = async (workspaceId, companyId, query = {}, reqContext = {}) => {
  const { page, limit, sort, all, ...filters } = query;
  if (String(reqContext.workLevel || "").toLowerCase() === "store" && reqContext.branchId) {
    filters.branchId = reqContext.branchId;
  }

  const result = await cashTransferSlipRepository.getSlips(
    workspaceId,
    companyId,
    filters,
    { page, limit, sort, all: all === "true" || all === true },
  );

  return {
    cashTransferSlips: result.slips.map((s) => s.toSafeObject()),
    total: result.total,
    page: result.page,
    limit: result.limit,
    summary: result.summary,
  };
};

const getCashTransferSlipById = async (id, companyId, workspaceId, reqContext = {}, userId = null) => {
  const slip = await cashTransferSlipRepository.findSlipByIdCompanyAndWorkspace(
    id,
    companyId,
    workspaceId,
  );
  if (!slip) {
    throw new ApiError(404, "Cash Transfer Slip not found.");
  }
  if (userId && String(reqContext.workLevel || "").toLowerCase() === "store") {
    await resolveStoreScopeAccess(workspaceId, userId, reqContext, "view", slip);
  }
  return slip.toSafeObject();
};

const getPendingIncomingForBranch = async (workspaceId, companyId, branchId = null, reqContext = {}) => {
  const targetBranchId =
    String(reqContext.workLevel || "").toLowerCase() === "store"
      ? reqContext.branchId
      : branchId;

  const res = await cashTransferSlipRepository.getPendingIncomingSummary(
    workspaceId,
    companyId,
    targetBranchId,
  );

  return {
    count: res.count,
    totalAmount: res.totalAmount,
    slips: res.slips.map((s) => s.toSafeObject()),
  };
};

const getCashInTransitSlips = async (workspaceId, companyId, query = {}, reqContext = {}) => {
  const { page = 1, limit = 50, branchId } = query;
  const effectiveBranchId =
    String(reqContext.workLevel || "").toLowerCase() === "store"
      ? reqContext.branchId
      : branchId;

  const filters = { status: CASH_TRANSFER_SLIP_STATUS.PREPARED };
  if (effectiveBranchId && effectiveBranchId !== "all") {
    filters.branchId = effectiveBranchId;
    filters.direction = "all";
  }

  const result = await cashTransferSlipRepository.getSlips(
    workspaceId,
    companyId,
    filters,
    { page, limit, sort: "-slipDate" },
  );

  const slips = result.slips.map((s) => s.toSafeObject());
  const totalInTransit = round2(slips.reduce((sum, s) => sum + (Number(s.amount) || 0), 0));

  return {
    cashInTransit: slips,
    totalInTransit,
    total: result.total,
    page: result.page,
    limit: result.limit,
  };
};

export default {
  createCashTransferSlip,
  confirmCashTransferSlipReceipt,
  rejectCashTransferSlip,
  cancelCashTransferSlip,
  getCashTransferSlips,
  getCashTransferSlipById,
  getPendingIncomingForBranch,
  getCashInTransitSlips,
};
