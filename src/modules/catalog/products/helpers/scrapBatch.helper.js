import Batch from "../models/batch.model.js";

const SCRAP_BATCH_TAG_PATTERN =
  /\s*\[(EXPIRED|BROKEN|SCRAP|IN|INCOMING|LOCAL|FRESH_RETURN)\]/gi;

const SCRAP_TYPE_TO_TAG = {
  BROKEN: "[BROKEN]",
  EXPIRED: "[EXPIRED]",
  FRESH_RETURN: "[FRESH_RETURN]",
  SCRAP: "[SCRAP]",
};

/**
 * Strip all scrap/origin bracket tags from a batch number.
 */
export const stripScrapBatchTags = (batchNo) =>
  String(batchNo || "")
    .replace(SCRAP_BATCH_TAG_PATTERN, "")
    .trim();

const buildScrapBatchLabels = (baseBatchNo, scrapType) => {
  const cleanBase = stripScrapBatchTags(baseBatchNo) || "STANDARD";
  const normalizedType = SCRAP_TYPE_TO_TAG[scrapType] ? scrapType : "SCRAP";
  const typeTag = SCRAP_TYPE_TO_TAG[normalizedType];
  const baseTaggedNo = `${cleanBase} ${typeTag}`;
  return {
    cleanBase,
    normalizedType,
    baseTaggedNo,
    incomingTaggedNo: `${baseTaggedNo} [INCOMING]`,
    localTaggedNo: `${baseTaggedNo} [LOCAL]`,
  };
};

const buildOriginFilter = (isIncoming) =>
  isIncoming
    ? { isIncoming: true }
    : { $or: [{ isIncoming: false }, { isIncoming: { $exists: false } }] };

const applySession = (query, session) =>
  session && query && typeof query.session === "function"
    ? query.session(session)
    : query;

const incrementExistingScrapBatch = async ({
  batchDoc,
  qty,
  cleanBase,
  normalizedType,
  isIncoming,
  expiryDate,
  incomingMetadata,
  session,
}) => {
  const delta = Math.max(0, Number(qty) || 0);
  batchDoc.scrapQty = (Number(batchDoc.scrapQty) || 0) + delta;
  if (normalizedType === "BROKEN") {
    batchDoc.brokenQty = (Number(batchDoc.brokenQty) || 0) + delta;
  } else if (normalizedType === "EXPIRED") {
    batchDoc.expiredQty = (Number(batchDoc.expiredQty) || 0) + delta;
  }
  batchDoc.scrapType = normalizedType;
  batchDoc.originalBatchNo = cleanBase;
  batchDoc.isIncoming = Boolean(isIncoming);
  batchDoc.isDeleted = false;
  if (!batchDoc.expiryDate && expiryDate) {
    batchDoc.expiryDate = expiryDate;
  }
  if (isIncoming && incomingMetadata) {
    if (incomingMetadata.sourceBranchId) batchDoc.sourceBranchId = incomingMetadata.sourceBranchId;
    if (incomingMetadata.sourceCompanyId) batchDoc.sourceCompanyId = incomingMetadata.sourceCompanyId;
    if (incomingMetadata.sourceConsignmentId) batchDoc.sourceConsignmentId = incomingMetadata.sourceConsignmentId;
    if (incomingMetadata.sourceTransferOrderId) batchDoc.sourceTransferOrderId = incomingMetadata.sourceTransferOrderId;
    if (incomingMetadata.sourceTransferOrderNo) batchDoc.sourceTransferOrderNo = incomingMetadata.sourceTransferOrderNo;
    if (incomingMetadata.purchaseBillId) batchDoc.purchaseBillId = incomingMetadata.purchaseBillId;
  }
  await batchDoc.save(session ? { session } : undefined);
  return batchDoc;
};

/**
 * Find or create a scrap Batch while strictly isolating current-branch
 * (isIncoming: false) batches from incoming (isIncoming: true) batches.
 */
export const upsertIsolatedScrapBatch = async ({
  workspaceId,
  branchId,
  productId,
  baseBatchNo,
  scrapType,
  qty,
  isIncoming = false,
  expiryDate = "",
  session = null,
  batchDefaults = {},
  incomingMetadata = {},
}) => {
  const {
    cleanBase,
    normalizedType,
    baseTaggedNo,
    incomingTaggedNo,
    localTaggedNo,
  } = buildScrapBatchLabels(baseBatchNo, scrapType);

  const originFilter = buildOriginFilter(isIncoming);
  const candidateBatchNos = isIncoming
    ? [incomingTaggedNo, baseTaggedNo]
    : [baseTaggedNo, localTaggedNo];

  const findSameOriginQuery = {
    workspaceId,
    branch_id: branchId,
    product: productId,
    $and: [
      originFilter,
      {
        $or: [
          { batchNo: { $in: candidateBatchNos } },
          { originalBatchNo: cleanBase, scrapType: normalizedType },
        ],
      },
    ],
  };

  let existingSameOrigin = await applySession(
    Batch.findOne(findSameOriginQuery),
    session
  );

  if (existingSameOrigin) {
    return incrementExistingScrapBatch({
      batchDoc: existingSameOrigin,
      qty,
      cleanBase,
      normalizedType,
      isIncoming,
      expiryDate,
      incomingMetadata,
      session,
    });
  }

  // Pick a batchNo that avoids colliding with an opposite-origin batch under the unique index
  let targetBatchNo = isIncoming ? incomingTaggedNo : baseTaggedNo;
  if (!isIncoming) {
    const occupiedOpposite = await applySession(
      Batch.findOne({
        branch_id: branchId,
        product: productId,
        batchNo: baseTaggedNo,
        isIncoming: true,
      }),
      session
    );
    if (occupiedOpposite) {
      targetBatchNo = localTaggedNo;
    }
  }

  const delta = Math.max(0, Number(qty) || 0);
  const buildNewBatchDoc = (chosenBatchNo) => ({
    ...batchDefaults,
    workspaceId,
    branch_id: branchId,
    product: productId,
    batchNo: chosenBatchNo,
    originalBatchNo: cleanBase,
    scrapType: normalizedType,
    batchQty: 0,
    scrapQty: delta,
    brokenQty: normalizedType === "BROKEN" ? delta : 0,
    expiredQty: normalizedType === "EXPIRED" ? delta : 0,
    isIncoming: Boolean(isIncoming),
    ...(isIncoming ? incomingMetadata : {}),
    expiryDate: expiryDate || batchDefaults.expiryDate || "",
    isDeleted: false,
  });

  const sessionOpt = session ? { session } : undefined;

  try {
    const created = await Batch.create([buildNewBatchDoc(targetBatchNo)], sessionOpt);
    return created[0];
  } catch (createErr) {
    if (createErr?.code !== 11000) {
      throw createErr;
    }

    // Re-check same origin first (e.g. concurrent request)
    existingSameOrigin = await applySession(
      Batch.findOne(findSameOriginQuery),
      session
    );
    if (existingSameOrigin) {
      return incrementExistingScrapBatch({
        batchDoc: existingSameOrigin,
        qty,
        cleanBase,
        normalizedType,
        isIncoming,
        expiryDate,
        incomingMetadata,
        session,
      });
    }

    // Opposite-origin batch holds targetBatchNo -> create with explicit origin tag
    const fallbackNo = isIncoming ? incomingTaggedNo : localTaggedNo;
    if (fallbackNo !== targetBatchNo) {
      try {
        const createdAlt = await Batch.create([buildNewBatchDoc(fallbackNo)], sessionOpt);
        return createdAlt[0];
      } catch (altErr) {
        if (altErr?.code !== 11000) throw altErr;
      }
    }

    const existingAlt = await applySession(
      Batch.findOne({
        workspaceId,
        branch_id: branchId,
        product: productId,
        batchNo: fallbackNo,
        ...originFilter,
      }),
      session
    );
    if (existingAlt) {
      return incrementExistingScrapBatch({
        batchDoc: existingAlt,
        qty,
        cleanBase,
        normalizedType,
        isIncoming,
        expiryDate,
        incomingMetadata,
        session,
      });
    }

    throw createErr;
  }
};

