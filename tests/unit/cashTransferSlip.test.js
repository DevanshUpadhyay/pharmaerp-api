import { jest, describe, it, expect, afterEach } from "@jest/globals";
import mongoose from "mongoose";
import CashTransaction from "../../src/modules/finance/treasury/cash-management/cash-transactions/models/cashTransaction.model.js";
import { CASH_SOURCE_TYPE } from "../../src/modules/finance/treasury/cash-management/cash-transactions/constants/cashTransaction.constant.js";
import {
  fetchShiftOperationalCashBuckets,
  computeExpectedDrawerCash,
} from "../../src/modules/operations/shared/shiftCashSummary.helper.js";
import { Shift } from "../../src/modules/operations/shifts/shift.model.js";
import { BusinessDay } from "../../src/modules/operations/business-days/businessDay.model.js";
import Account from "../../src/modules/finance/chart-of-accounts/models/account.model.js";
import BranchCash from "../../src/modules/finance/treasury/cash-management/branch-cash/models/branchCash.model.js";
import Branch from "../../src/modules/organization/branches/models/branch.model.js";
import { BRANCH_STATUS } from "../../src/modules/organization/branches/constants/branch.constant.js";
import ledgerPyramidRepository from "../../src/modules/finance/ledger/repositories/ledgerPyramid.repository.js";
import cashTransferSlipRepository from "../../src/modules/finance/treasury/cash-transfer-slips/repositories/cashTransferSlip.repository.js";
import CashTransferSlip from "../../src/modules/finance/treasury/cash-transfer-slips/models/cashTransferSlip.model.js";
import cashTransferSlipService from "../../src/modules/finance/treasury/cash-transfer-slips/services/cashTransferSlip.service.js";
import branchCashRepository from "../../src/modules/finance/treasury/cash-management/branch-cash/repositories/branchCash.repository.js";
import branchCashService from "../../src/modules/finance/treasury/cash-management/branch-cash/services/branchCash.service.js";
import journalVoucherService from "../../src/modules/finance/journal-vouchers/services/journalVoucher.service.js";
import journalCancellationService from "../../src/modules/finance/journal-vouchers/services/journalCancellation.service.js";
import cashTransactionRepository from "../../src/modules/finance/treasury/cash-management/cash-transactions/repositories/cashTransaction.repository.js";
import memberAccessService from "../../src/modules/core/access-control/services/memberAccess.service.js";
import { getTodayISTString } from "../../src/utils/istDate.js";

const makeSession = () => ({
  startTransaction: jest.fn(),
  commitTransaction: jest.fn().mockResolvedValue(true),
  abortTransaction: jest.fn().mockResolvedValue(true),
  endSession: jest.fn(),
  inTransaction: jest.fn().mockReturnValue(true),
});

describe("Cash Transfer Slip — Shift, Day, Ledger & Full Lifecycle (Phase 2-4)", () => {
  const workspaceId = new mongoose.Types.ObjectId();
  const companyId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const fromBranchId = new mongoose.Types.ObjectId();
  const toBranchId = new mongoose.Types.ObjectId();
  const shiftId = new mongoose.Types.ObjectId();
  const businessDayId = new mongoose.Types.ObjectId();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("fetchShiftOperationalCashBuckets tracks CASH_TRANSFER_SLIP in cashTransferInTotal and cashTransferInCount", async () => {
    jest.spyOn(CashTransaction, "find").mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([
          {
            sourceType: CASH_SOURCE_TYPE.CASH_TRANSFER_SLIP,
            transactionType: "CASH_IN",
            direction: "CREDIT",
            amount: 15000,
            shiftId,
          },
          {
            sourceType: CASH_SOURCE_TYPE.CASH_TRANSFER_SLIP,
            transactionType: "CASH_IN",
            direction: "CREDIT",
            amount: 5000,
            shiftId,
          },
        ]),
      }),
    });

    const buckets = await fetchShiftOperationalCashBuckets({
      _id: shiftId,
      workspaceId,
      companyId,
      branchId: toBranchId,
      openedAt: new Date(),
    });

    expect(buckets.cashTransferInTotal).toBe(20000);
    expect(buckets.cashTransferInCount).toBe(2);
  });

  it("computeExpectedDrawerCash adds cashTransferInTotal into expectedCash", () => {
    const { expectedCash } = computeExpectedDrawerCash({
      openingFloatAmount: 2000,
      totalCashSales: 3000,
      cashTransferInTotal: 15000,
    });
    expect(expectedCash).toBe(20000);
  });

  it("Shift and BusinessDay schemas declare cashTransferInTotal and cashTransferInCount", () => {
    expect(Shift.schema.path("cashTransferInTotal")).toBeDefined();
    expect(Shift.schema.path("cashTransferInCount")).toBeDefined();
    expect(BusinessDay.schema.path("cashTransferInTotal")).toBeDefined();
    expect(BusinessDay.schema.path("cashTransferInCount")).toBeDefined();
  });

  it("resolveExcludedBranchCashIds exempts SYS-BRANCH-CASH-TRANSIT alongside SYS-COUNTER-CASH and SYS-CASH-IN-TRANSIT", async () => {
    const findAccountSpy = jest.spyOn(Account, "find").mockReturnValue({
      select: jest.fn().mockResolvedValue([]),
    });
    jest.spyOn(BranchCash, "find").mockReturnValue({
      select: jest.fn().mockResolvedValue([]),
    });

    await ledgerPyramidRepository.resolveExcludedBranchCashIds(
      workspaceId.toString(),
      companyId.toString(),
      fromBranchId.toString(),
    );

    const filterArg = findAccountSpy.mock.calls[0][0];
    expect(filterArg.accountCode.$nin).toContain("SYS-BRANCH-CASH-TRANSIT");
  });

  it("createCashTransferSlip deducts strictly from fromBranch FROZEN cash (works with no open shift/day) and posts Step-1 CONTRA JV", async () => {
    const fakeSession = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);

    const fromCashLedgerId = new mongoose.Types.ObjectId();
    const transitAccountId = new mongoose.Types.ObjectId();
    const dispatchJvId = new mongoose.Types.ObjectId();
    const slipId = new mongoose.Types.ObjectId();

    jest.spyOn(Branch, "findOne")
      .mockResolvedValueOnce({
        _id: fromBranchId,
        workspaceId,
        companyId,
        name: "Main Store",
        status: BRANCH_STATUS.ACTIVE,
        isDeleted: false,
      })
      .mockResolvedValueOnce({
        _id: toBranchId,
        workspaceId,
        companyId,
        name: "Annex Store",
        status: BRANCH_STATUS.ACTIVE,
        isDeleted: false,
      });

    jest.spyOn(branchCashRepository, "findByBranchId").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      branchId: fromBranchId,
      ledgerAccountId: fromCashLedgerId,
    });
    jest.spyOn(branchCashService, "initializeBranchCash").mockResolvedValue({});
    const deductSpy = jest.spyOn(branchCashService, "deductFromFrozen").mockResolvedValue({});
    const ledgerPushSpy = jest.spyOn(branchCashRepository, "pushFrozenLedgerEntry").mockResolvedValue({});

    jest.spyOn(Account, "findOne").mockReturnValue({
      select: jest.fn().mockReturnValue({
        session: jest.fn().mockResolvedValue({ _id: transitAccountId, accountCode: "SYS-BRANCH-CASH-TRANSIT" }),
      }),
    });
    jest.spyOn(cashTransferSlipRepository, "getNextSlipNumber").mockResolvedValue("CSL-2026-00001");
    const jvSpy = jest.spyOn(journalVoucherService, "createJournalVoucher").mockResolvedValue({ _id: dispatchJvId });
    const createSlipSpy = jest.spyOn(cashTransferSlipRepository, "createSlip").mockResolvedValue({
      _id: slipId,
      slipNumber: "CSL-2026-00001",
      status: "PREPARED",
    });
    const dispatchCtId = new mongoose.Types.ObjectId();
    jest.spyOn(cashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CT-2026-00088");
    const ctCreateSpy = jest.spyOn(CashTransaction, "create").mockResolvedValue([{ _id: dispatchCtId }]);
    const slipUpdateSpy = jest.spyOn(CashTransferSlip, "updateOne").mockResolvedValue({ modifiedCount: 1 });
    jest.spyOn(cashTransferSlipRepository, "findSlipByIdCompanyAndWorkspace").mockResolvedValue({
      toSafeObject: () => ({
        _id: slipId,
        slipNumber: "CSL-2026-00001",
        status: "PREPARED",
        amount: 10000,
        sourcePartition: "frozen",
        destinationPartition: "running",
        dispatchCashTransactionId: dispatchCtId,
      }),
    });

    const result = await cashTransferSlipService.createCashTransferSlip(
      workspaceId.toString(),
      companyId.toString(),
      userId.toString(),
      {
        slipDate: getTodayISTString(),
        fromBranchId: fromBranchId.toString(),
        toBranchId: toBranchId.toString(),
        amount: 10000,
        denominations: [{ denomination: 500, quantity: 20 }],
        carrierName: "Ramesh",
      },
      { workLevel: "business" },
    );

    expect(deductSpy).toHaveBeenCalledWith(
      fromBranchId.toString(),
      companyId.toString(),
      userId.toString(),
      10000,
      [{ denomination: 500, quantity: 20, subtotal: 10000 }],
      { session: fakeSession },
    );
    expect(ledgerPushSpy).toHaveBeenCalled();
    expect(jvSpy).toHaveBeenCalledWith(
      workspaceId.toString(),
      companyId.toString(),
      userId.toString(),
      expect.objectContaining({
        voucherType: "CONTRA",
        status: "POSTED",
        lines: [
          expect.objectContaining({ accountId: transitAccountId, debit: 10000, credit: 0 }),
          expect.objectContaining({ accountId: fromCashLedgerId, debit: 0, credit: 10000 }),
        ],
      }),
      { session: fakeSession },
    );
    expect(createSlipSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        slipNumber: "CSL-2026-00001",
        status: "PREPARED",
        sourcePartition: "frozen",
        destinationPartition: "running",
      }),
      { session: fakeSession },
    );
    expect(ctCreateSpy).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          branchId: fromBranchId.toString(),
          cashPartition: "frozen",
          sourceType: CASH_SOURCE_TYPE.CASH_TRANSFER_SLIP,
          sourceId: slipId,
          transactionType: "CASH_OUT",
          direction: "DEBIT",
          amount: 10000,
          cashLedgerAccountId: fromCashLedgerId,
          counterpartyAccountId: transitAccountId,
          settlementStatus: "DIRECT",
          shiftId: null,
          businessDayId: null,
          journalVoucherId: dispatchJvId,
          status: "POSTED",
        }),
      ],
      { session: fakeSession },
    );
    expect(slipUpdateSpy).toHaveBeenCalledWith(
      { _id: slipId },
      { $set: { dispatchCashTransactionId: dispatchCtId } },
      { session: fakeSession },
    );
    expect(fakeSession.commitTransaction).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("PREPARED");
  });

  it("createCashTransferSlip blocks same-branch transfer and Store IDOR cross-branch dispatch", async () => {
    await expect(
      cashTransferSlipService.createCashTransferSlip(
        workspaceId.toString(),
        companyId.toString(),
        userId.toString(),
        {
          slipDate: getTodayISTString(),
          fromBranchId: fromBranchId.toString(),
          toBranchId: fromBranchId.toString(),
          amount: 500,
          denominations: [{ denomination: 500, quantity: 1 }],
        },
        { workLevel: "business" },
      ),
    ).rejects.toThrow(/different/i);

    jest.spyOn(memberAccessService, "hasBranchAccess").mockResolvedValue(true);
    await expect(
      cashTransferSlipService.createCashTransferSlip(
        workspaceId.toString(),
        companyId.toString(),
        userId.toString(),
        {
          slipDate: getTodayISTString(),
          fromBranchId: fromBranchId.toString(),
          toBranchId: toBranchId.toString(),
          amount: 500,
          denominations: [{ denomination: 500, quantity: 1 }],
        },
        { workLevel: "store", branchId: toBranchId.toString() },
      ),
    ).rejects.toThrow(/active store branch/i);
  });

  it("confirmCashTransferSlipReceipt blocks when destination branch shift is closed (400)", async () => {
    const fakeSession = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);

    const slipId = new mongoose.Types.ObjectId();
    jest.spyOn(cashTransferSlipRepository, "findSlipByIdCompanyAndWorkspace").mockResolvedValue({
      _id: slipId,
      fromBranchId,
      toBranchId,
      slipNumber: "CSL-2026-00001",
      amount: 10000,
      denominations: [{ denomination: 500, quantity: 20, subtotal: 10000 }],
      status: "PREPARED",
    });

    jest.spyOn(BusinessDay, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: businessDayId,
        branchId: toBranchId,
        status: "open",
        istDate: getTodayISTString(),
        businessDate: new Date(),
      }),
    });
    jest.spyOn(Shift, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue(null),
    });

    await expect(
      cashTransferSlipService.confirmCashTransferSlipReceipt(
        slipId.toString(),
        workspaceId.toString(),
        companyId.toString(),
        userId.toString(),
        {},
        { workLevel: "business" },
      ),
    ).rejects.toThrow(/shift is closed/i);

    expect(fakeSession.abortTransaction).toHaveBeenCalledTimes(1);
    expect(fakeSession.commitTransaction).not.toHaveBeenCalled();
  });

  it("confirmCashTransferSlipReceipt adds to RUNNING cash, posts SYS-COUNTER-CASH JV & CashTransaction when open today shift exists", async () => {
    const fakeSession = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);

    const slipId = new mongoose.Types.ObjectId();
    const transitAccountId = new mongoose.Types.ObjectId();
    const counterCashAccountId = new mongoose.Types.ObjectId();
    const receiptJvId = new mongoose.Types.ObjectId();
    const cashTxId = new mongoose.Types.ObjectId();

    const preparedSlip = {
      _id: slipId,
      fromBranchId,
      toBranchId,
      slipNumber: "CSL-2026-00002",
      amount: 10000,
      denominations: [{ denomination: 500, quantity: 20, subtotal: 10000 }],
      status: "PREPARED",
    };

    jest.spyOn(cashTransferSlipRepository, "findSlipByIdCompanyAndWorkspace")
      .mockResolvedValueOnce(preparedSlip)
      .mockResolvedValueOnce({
        toSafeObject: () => ({
          _id: slipId,
          slipNumber: "CSL-2026-00002",
          status: "RECEIVED",
          toShiftId: shiftId,
          receiptCashTransactionId: cashTxId,
        }),
      });

    jest.spyOn(BusinessDay, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: businessDayId,
        branchId: toBranchId,
        status: "open",
        istDate: getTodayISTString(),
        businessDate: new Date(),
      }),
    });
    jest.spyOn(Shift, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: shiftId,
        branchId: toBranchId,
        businessDayId,
        status: "open",
        istDate: getTodayISTString(),
        date: new Date(),
      }),
    });

    const claimSpy = jest.spyOn(cashTransferSlipRepository, "claimPreparedSlip").mockResolvedValue({
      ...preparedSlip,
      status: "RECEIVED",
    });
    const addRunSpy = jest.spyOn(branchCashRepository, "addRunningDenominations").mockResolvedValue({});

    jest.spyOn(Account, "findOne")
      .mockReturnValueOnce({
        select: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue({ _id: transitAccountId, accountCode: "SYS-BRANCH-CASH-TRANSIT" }),
        }),
      })
      .mockReturnValueOnce({
        select: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue({ _id: counterCashAccountId, accountCode: "SYS-COUNTER-CASH" }),
        }),
      });

    const jvSpy = jest.spyOn(journalVoucherService, "createJournalVoucher").mockResolvedValue({ _id: receiptJvId });
    jest.spyOn(cashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CT-2026-00099");
    const ctCreateSpy = jest.spyOn(CashTransaction, "create").mockResolvedValue([{ _id: cashTxId }]);
    const updateOneSpy = jest.spyOn(
      (await import("../../src/modules/finance/treasury/cash-transfer-slips/models/cashTransferSlip.model.js")).default,
      "updateOne",
    ).mockResolvedValue({ modifiedCount: 1 });

    const res = await cashTransferSlipService.confirmCashTransferSlipReceipt(
      slipId.toString(),
      workspaceId.toString(),
      companyId.toString(),
      userId.toString(),
      {
        receivedDenominations: [{ denomination: 500, quantity: 20 }],
        receiptNote: "Counted at counter",
      },
      { workLevel: "business" },
    );

    expect(claimSpy).toHaveBeenCalledTimes(1);
    expect(addRunSpy).toHaveBeenCalledWith(
      toBranchId,
      companyId.toString(),
      [{ denomination: 500, quantity: 20, subtotal: 10000 }],
      userId.toString(),
      { session: fakeSession },
    );
    expect(jvSpy).toHaveBeenCalledWith(
      workspaceId.toString(),
      companyId.toString(),
      userId.toString(),
      expect.objectContaining({
        voucherType: "CONTRA",
        status: "POSTED",
        lines: [
          expect.objectContaining({ accountId: counterCashAccountId, debit: 10000, credit: 0 }),
          expect.objectContaining({ accountId: transitAccountId, debit: 0, credit: 10000 }),
        ],
      }),
      { session: fakeSession },
    );
    expect(ctCreateSpy).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          branchId: toBranchId,
          cashPartition: "running",
          sourceType: CASH_SOURCE_TYPE.CASH_TRANSFER_SLIP,
          sourceId: slipId,
          settlementStatus: "PENDING_DAY_CLOSE",
          shiftId,
          businessDayId,
          amount: 10000,
        }),
      ],
      { session: fakeSession },
    );
    expect(updateOneSpy).toHaveBeenCalled();
    expect(fakeSession.commitTransaction).toHaveBeenCalledTimes(1);
    expect(res.status).toBe("RECEIVED");
  });

  it("rejectCashTransferSlip cancels Step-1 JV with { session } and restores FROZEN notes to fromBranch without shift", async () => {
    const fakeSession = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);

    const slipId = new mongoose.Types.ObjectId();
    const dispatchJvId = new mongoose.Types.ObjectId();
    const reversalJvId = new mongoose.Types.ObjectId();
    const dispatchCtId = new mongoose.Types.ObjectId();
    const reversalCtId = new mongoose.Types.ObjectId();
    const fromCashLedgerId = new mongoose.Types.ObjectId();
    const transitAccountId = new mongoose.Types.ObjectId();
    const preparedSlip = {
      _id: slipId,
      fromBranchId,
      toBranchId,
      slipNumber: "CSL-2026-00003",
      amount: 5000,
      denominations: [{ denomination: 500, quantity: 10, subtotal: 5000 }],
      dispatchJournalVoucherId: dispatchJvId,
      dispatchCashTransactionId: dispatchCtId,
      status: "PREPARED",
    };

    jest.spyOn(cashTransferSlipRepository, "findSlipByIdCompanyAndWorkspace")
      .mockResolvedValueOnce(preparedSlip)
      .mockResolvedValueOnce({
        toSafeObject: () => ({
          _id: slipId,
          status: "REJECTED",
          reversalCashTransactionId: reversalCtId,
          reversalJournalVoucherId: reversalJvId,
        }),
      });
    jest.spyOn(cashTransferSlipRepository, "claimPreparedSlip").mockResolvedValue({
      ...preparedSlip,
      status: "REJECTED",
    });
    const cancelJvSpy = jest
      .spyOn(journalCancellationService, "cancelJournalVoucher")
      .mockResolvedValue({ reversalVoucherId: reversalJvId });
    jest.spyOn(branchCashRepository, "findByBranchId").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      branchId: fromBranchId,
      ledgerAccountId: fromCashLedgerId,
    });
    jest.spyOn(Account, "findOne").mockReturnValue({
      select: jest.fn().mockReturnValue({
        session: jest
          .fn()
          .mockResolvedValue({ _id: transitAccountId, accountCode: "SYS-BRANCH-CASH-TRANSIT" }),
      }),
    });
    jest.spyOn(cashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CT-2026-00102");
    const ctCreateSpy = jest.spyOn(CashTransaction, "create").mockResolvedValue([{ _id: reversalCtId }]);
    const slipUpdateSpy = jest.spyOn(CashTransferSlip, "updateOne").mockResolvedValue({ modifiedCount: 1 });
    const addFrozenSpy = jest.spyOn(branchCashRepository, "addFrozenDenominations").mockResolvedValue({});
    const pushFrozenSpy = jest.spyOn(branchCashRepository, "pushFrozenLedgerEntry").mockResolvedValue({});

    const res = await cashTransferSlipService.rejectCashTransferSlip(
      slipId.toString(),
      workspaceId.toString(),
      companyId.toString(),
      userId.toString(),
      { reason: "Short by one 500 note" },
      { workLevel: "business" },
    );

    expect(cancelJvSpy).toHaveBeenCalledWith(
      dispatchJvId,
      companyId.toString(),
      workspaceId.toString(),
      userId.toString(),
      expect.objectContaining({
        session: fakeSession,
        reason: "Short by one 500 note",
      }),
    );
    expect(ctCreateSpy).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          branchId: fromBranchId,
          cashPartition: "frozen",
          sourceType: CASH_SOURCE_TYPE.CASH_TRANSFER_SLIP,
          sourceId: slipId,
          transactionType: "CASH_IN",
          direction: "CREDIT",
          amount: 5000,
          cashLedgerAccountId: fromCashLedgerId,
          counterpartyAccountId: transitAccountId,
          settlementStatus: "DIRECT",
          shiftId: null,
          businessDayId: null,
          journalVoucherId: reversalJvId,
          status: "POSTED",
        }),
      ],
      { session: fakeSession },
    );
    expect(slipUpdateSpy).toHaveBeenCalledWith(
      { _id: slipId },
      {
        $set: {
          reversalCashTransactionId: reversalCtId,
          reversalJournalVoucherId: reversalJvId,
        },
      },
      { session: fakeSession },
    );
    expect(addFrozenSpy).toHaveBeenCalledWith(
      fromBranchId,
      companyId.toString(),
      preparedSlip.denominations,
      userId.toString(),
      { session: fakeSession },
    );
    expect(pushFrozenSpy).toHaveBeenCalled();
    expect(fakeSession.commitTransaction).toHaveBeenCalledTimes(1);
    expect(res.status).toBe("REJECTED");
  });

  it("cancelCashTransferSlip blocks cancelling an already RECEIVED slip", async () => {
    const fakeSession = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);

    const slipId = new mongoose.Types.ObjectId();
    jest.spyOn(cashTransferSlipRepository, "findSlipByIdCompanyAndWorkspace").mockResolvedValue({
      _id: slipId,
      fromBranchId,
      toBranchId,
      status: "RECEIVED",
    });

    await expect(
      cashTransferSlipService.cancelCashTransferSlip(
        slipId.toString(),
        workspaceId.toString(),
        companyId.toString(),
        userId.toString(),
        { reason: "Mistake" },
        { workLevel: "business" },
      ),
    ).rejects.toThrow(/already been received/i);
  });

  it("confirmCashTransferSlipReceipt blocks concurrent double-confirm (409) and note-count mismatch (400)", async () => {
    const fakeSession = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);

    const slipId = new mongoose.Types.ObjectId();
    const preparedSlip = {
      _id: slipId,
      fromBranchId,
      toBranchId,
      slipNumber: "CSL-2026-00004",
      amount: 1000,
      denominations: [{ denomination: 500, quantity: 2, subtotal: 1000 }],
      status: "PREPARED",
    };

    jest.spyOn(cashTransferSlipRepository, "findSlipByIdCompanyAndWorkspace").mockResolvedValue(preparedSlip);
    jest.spyOn(BusinessDay, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: businessDayId,
        branchId: toBranchId,
        status: "open",
        istDate: getTodayISTString(),
        businessDate: new Date(),
      }),
    });
    jest.spyOn(Shift, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: shiftId,
        branchId: toBranchId,
        businessDayId,
        status: "open",
        istDate: getTodayISTString(),
        date: new Date(),
      }),
    });

    // Note mismatch: 10x100 = 1000 instead of 2x500
    await expect(
      cashTransferSlipService.confirmCashTransferSlipReceipt(
        slipId.toString(),
        workspaceId.toString(),
        companyId.toString(),
        userId.toString(),
        { receivedDenominations: [{ denomination: 100, quantity: 10 }] },
        { workLevel: "business" },
      ),
    ).rejects.toThrow(/do not match/i);

    // Concurrent claim failure
    jest.spyOn(cashTransferSlipRepository, "claimPreparedSlip").mockResolvedValue(null);
    await expect(
      cashTransferSlipService.confirmCashTransferSlipReceipt(
        slipId.toString(),
        workspaceId.toString(),
        companyId.toString(),
        userId.toString(),
        { receivedDenominations: [{ denomination: 500, quantity: 2 }] },
        { workLevel: "business" },
      ),
    ).rejects.toThrow(/already processed/i);
  });

  it("Store IDOR blocks sender branch from confirming/rejecting own outgoing slip, and blocks receiver branch from cancelling incoming slip", async () => {
    const fakeSession = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);

    const slipId = new mongoose.Types.ObjectId();
    jest.spyOn(cashTransferSlipRepository, "findSlipByIdCompanyAndWorkspace").mockResolvedValue({
      _id: slipId,
      fromBranchId,
      toBranchId,
      status: "PREPARED",
      denominations: [{ denomination: 500, quantity: 2, subtotal: 1000 }],
      amount: 1000,
    });
    jest.spyOn(memberAccessService, "hasBranchAccess").mockResolvedValue(true);

    await expect(
      cashTransferSlipService.confirmCashTransferSlipReceipt(
        slipId.toString(),
        workspaceId.toString(),
        companyId.toString(),
        userId.toString(),
        {},
        { workLevel: "store", branchId: fromBranchId.toString() },
      ),
    ).rejects.toThrow(/only the destination store branch/i);

    await expect(
      cashTransferSlipService.cancelCashTransferSlip(
        slipId.toString(),
        workspaceId.toString(),
        companyId.toString(),
        userId.toString(),
        { reason: "Not allowed" },
        { workLevel: "store", branchId: toBranchId.toString() },
      ),
    ).rejects.toThrow(/only dispatch or cancel/i);
  });

  it("Store-level confirm, reject, and cancel succeed when slip branch refs are populated Mongoose subdocuments", async () => {
    const fakeSession = makeSession();
    jest.spyOn(mongoose, "startSession").mockResolvedValue(fakeSession);
    jest.spyOn(memberAccessService, "hasBranchAccess").mockResolvedValue(true);

    const slipId = new mongoose.Types.ObjectId();
    const transitAccountId = new mongoose.Types.ObjectId();
    const counterCashAccountId = new mongoose.Types.ObjectId();

    const populatedPreparedSlip = {
      _id: slipId,
      fromBranchId: { _id: fromBranchId, name: "Main Store", branchCode: "BR1" },
      toBranchId: { _id: toBranchId, name: "Annex Store", branchCode: "BR2" },
      slipNumber: "CSL-2026-00011",
      amount: 1000,
      denominations: [{ denomination: 500, quantity: 2, subtotal: 1000 }],
      dispatchJournalVoucherId: { _id: new mongoose.Types.ObjectId(), voucherNumber: "JV-1" },
      status: "PREPARED",
    };

    // 1. Receiving branch at Store level confirms populated incoming slip
    jest.spyOn(cashTransferSlipRepository, "findSlipByIdCompanyAndWorkspace")
      .mockResolvedValueOnce(populatedPreparedSlip)
      .mockResolvedValueOnce({
        fromBranchId: { _id: fromBranchId, name: "Main Store" },
        toBranchId: { _id: toBranchId, name: "Annex Store" },
        toSafeObject: () => ({ _id: slipId, status: "RECEIVED" }),
      });

    jest.spyOn(BusinessDay, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: businessDayId,
        branchId: toBranchId,
        status: "open",
        istDate: getTodayISTString(),
        businessDate: new Date(),
      }),
    });
    jest.spyOn(Shift, "findOne").mockReturnValue({
      session: jest.fn().mockResolvedValue({
        _id: shiftId,
        branchId: toBranchId,
        businessDayId,
        status: "open",
        istDate: getTodayISTString(),
        date: new Date(),
      }),
    });
    jest.spyOn(cashTransferSlipRepository, "claimPreparedSlip").mockResolvedValue(populatedPreparedSlip);
    jest.spyOn(branchCashRepository, "addRunningDenominations").mockResolvedValue({});
    jest.spyOn(Account, "findOne")
      .mockReturnValueOnce({
        select: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue({ _id: transitAccountId, accountCode: "SYS-BRANCH-CASH-TRANSIT" }),
        }),
      })
      .mockReturnValueOnce({
        select: jest.fn().mockReturnValue({
          session: jest.fn().mockResolvedValue({ _id: counterCashAccountId, accountCode: "SYS-COUNTER-CASH" }),
        }),
      });
    jest.spyOn(journalVoucherService, "createJournalVoucher").mockResolvedValue({ _id: new mongoose.Types.ObjectId() });
    jest.spyOn(cashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CT-2026-00105");
    jest.spyOn(CashTransaction, "create").mockResolvedValue([{ _id: new mongoose.Types.ObjectId() }]);
    jest.spyOn(
      (await import("../../src/modules/finance/treasury/cash-transfer-slips/models/cashTransferSlip.model.js")).default,
      "updateOne",
    ).mockResolvedValue({ modifiedCount: 1 });

    const confirmRes = await cashTransferSlipService.confirmCashTransferSlipReceipt(
      slipId.toString(),
      workspaceId.toString(),
      companyId.toString(),
      userId.toString(),
      { receivedDenominations: [{ denomination: 500, quantity: 2 }] },
      { workLevel: "store", branchId: toBranchId.toString() },
    );
    expect(confirmRes.status).toBe("RECEIVED");

    // 2. Sending branch at Store level cancels populated outgoing slip
    jest.spyOn(cashTransferSlipRepository, "findSlipByIdCompanyAndWorkspace")
      .mockResolvedValueOnce(populatedPreparedSlip)
      .mockResolvedValueOnce({
        fromBranchId: { _id: fromBranchId, name: "Main Store" },
        toBranchId: { _id: toBranchId, name: "Annex Store" },
        toSafeObject: () => ({ _id: slipId, status: "CANCELLED" }),
      });
    jest.spyOn(journalCancellationService, "cancelJournalVoucher").mockResolvedValue({
      reversalVoucherId: new mongoose.Types.ObjectId(),
    });
    jest.spyOn(branchCashRepository, "findByBranchId").mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      branchId: fromBranchId,
      ledgerAccountId: new mongoose.Types.ObjectId(),
    });
    jest.spyOn(Account, "findOne").mockReturnValue({
      select: jest.fn().mockReturnValue({
        session: jest
          .fn()
          .mockResolvedValue({ _id: transitAccountId, accountCode: "SYS-BRANCH-CASH-TRANSIT" }),
      }),
    });
    jest.spyOn(cashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CT-2026-00106");
    jest.spyOn(branchCashRepository, "addFrozenDenominations").mockResolvedValue({});
    jest.spyOn(branchCashRepository, "pushFrozenLedgerEntry").mockResolvedValue({});

    const cancelRes = await cashTransferSlipService.cancelCashTransferSlip(
      slipId.toString(),
      workspaceId.toString(),
      companyId.toString(),
      userId.toString(),
      { reason: "Cancelled by sender store" },
      { workLevel: "store", branchId: fromBranchId.toString() },
    );
    expect(cancelRes.status).toBe("CANCELLED");

    // 3. Receiving branch at Store level rejects populated incoming slip
    jest.spyOn(Account, "findOne").mockReturnValue({
      select: jest.fn().mockReturnValue({
        session: jest
          .fn()
          .mockResolvedValue({ _id: transitAccountId, accountCode: "SYS-BRANCH-CASH-TRANSIT" }),
      }),
    });
    jest.spyOn(cashTransactionRepository, "getNextTransactionNumber").mockResolvedValue("CT-2026-00107");
    jest.spyOn(cashTransferSlipRepository, "findSlipByIdCompanyAndWorkspace")
      .mockResolvedValueOnce(populatedPreparedSlip)
      .mockResolvedValueOnce({
        fromBranchId: { _id: fromBranchId, name: "Main Store" },
        toBranchId: { _id: toBranchId, name: "Annex Store" },
        toSafeObject: () => ({ _id: slipId, status: "REJECTED" }),
      });

    const rejectRes = await cashTransferSlipService.rejectCashTransferSlip(
      slipId.toString(),
      workspaceId.toString(),
      companyId.toString(),
      userId.toString(),
      { reason: "Seal torn" },
      { workLevel: "store", branchId: toBranchId.toString() },
    );
    expect(rejectRes.status).toBe("REJECTED");
  });
});
