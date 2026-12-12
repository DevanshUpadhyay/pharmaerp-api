import mongoose from "mongoose";
import ApiError from "../../../utils/ApiError.js";
import Company from "../../organization/companies/models/company.model.js";
import InterCompanyConnection, {
  INTER_COMPANY_CONNECTION_STATUS,
} from "../models/interCompanyConnection.model.js";

const normalizePhone10 = (val) => {
  const digits = String(val || "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits;
};

const normalizeGstin = (val) =>
  String(val || "")
    .trim()
    .toUpperCase();

const extractCompanyMobile = (company) =>
  (
    company?.phones?.mobile ||
    company?.phones?.whatsapp ||
    company?.phone?.mobile ||
    (typeof company?.phone === "string" ? company.phone : "") ||
    ""
  ).trim();

const formatPartnerCompany = (company) => {
  if (!company) return null;
  return {
    _id: company._id,
    id: String(company._id),
    name: company.name || company.legalName || "Partner Company",
    legalName: company.legalName || "",
    code: company.code || "",
    gstNumber: company.gstin || company.gstNumber || "",
    mobile: extractCompanyMobile(company),
    city: company.address?.city || "",
    state: company.address?.state || "",
  };
};

const canonicalPair = (id1, id2) => {
  const s1 = String(id1);
  const s2 = String(id2);
  if (s1 < s2) {
    return {
      companyAId: new mongoose.Types.ObjectId(s1),
      companyBId: new mongoose.Types.ObjectId(s2),
    };
  }
  return {
    companyAId: new mongoose.Types.ObjectId(s2),
    companyBId: new mongoose.Types.ObjectId(s1),
  };
};

/**
 * Find another active PharmaERP Company strictly by exact 10-digit phone or exact 15-char GSTIN.
 * Never resolves by company/business name.
 */
const findPartnerCompanyByIdentifiers = async ({
  currentCompanyId,
  phone,
  gstin,
}) => {
  if (!currentCompanyId || !mongoose.Types.ObjectId.isValid(currentCompanyId)) {
    return null;
  }

  const cleanPhone = normalizePhone10(phone);
  const cleanGstin = normalizeGstin(gstin);

  if (cleanPhone.length < 10 && cleanGstin.length !== 15) {
    return null;
  }

  const currentCompanyObjId = new mongoose.Types.ObjectId(currentCompanyId);
  const companies = await Company.find({
    _id: { $ne: currentCompanyObjId },
    isDeleted: false,
  })
    .select("_id workspaceId name legalName gstin gstNumber code address phones")
    .lean();

  if (!Array.isArray(companies) || companies.length === 0) return null;

  if (cleanGstin.length === 15) {
    const byGstin = companies.find((c) => {
      const cGst = normalizeGstin(c.gstin || c.gstNumber);
      return cGst.length === 15 && cGst === cleanGstin;
    });
    if (byGstin) return byGstin;
  }

  if (cleanPhone.length >= 10) {
    const byPhone = companies.find((c) => {
      const p1 = normalizePhone10(c.phones?.mobile);
      const p2 = normalizePhone10(c.phones?.whatsapp);
      const p3 = normalizePhone10(c.phone?.mobile || (typeof c.phone === "string" ? c.phone : ""));
      return (
        (p1.length >= 10 && p1 === cleanPhone) ||
        (p2.length >= 10 && p2 === cleanPhone) ||
        (p3.length >= 10 && p3 === cleanPhone)
      );
    });
    if (byPhone) return byPhone;
  }

  return null;
};

const getConnectionBetween = async (companyId1, companyId2) => {
  if (
    !companyId1 ||
    !companyId2 ||
    !mongoose.Types.ObjectId.isValid(companyId1) ||
    !mongoose.Types.ObjectId.isValid(companyId2) ||
    String(companyId1) === String(companyId2)
  ) {
    return null;
  }

  const pair = canonicalPair(companyId1, companyId2);
  return InterCompanyConnection.findOne(pair).lean();
};

const areCompaniesConnected = async (companyId1, companyId2) => {
  const conn = await getConnectionBetween(companyId1, companyId2);
  return Boolean(conn && conn.status === INTER_COMPANY_CONNECTION_STATUS.ACCEPTED);
};

const getRelativeConnectionState = (connection, currentCompanyId) => {
  if (!connection) {
    return {
      connectionStatus: "NONE",
      connectionId: null,
      canSendRequest: true,
      canAccept: false,
    };
  }

  const currentStr = String(currentCompanyId);
  if (connection.status === INTER_COMPANY_CONNECTION_STATUS.ACCEPTED) {
    return {
      connectionStatus: "ACCEPTED",
      connectionId: String(connection._id),
      canSendRequest: false,
      canAccept: false,
    };
  }

  if (connection.status === INTER_COMPANY_CONNECTION_STATUS.PENDING) {
    const isSender = String(connection.requestedByCompanyId) === currentStr;
    return {
      connectionStatus: isSender ? "PENDING_SENT" : "PENDING_RECEIVED",
      connectionId: String(connection._id),
      canSendRequest: false,
      canAccept: !isSender,
    };
  }

  return {
    connectionStatus: "REJECTED",
    connectionId: String(connection._id),
    canSendRequest: true,
    canAccept: false,
  };
};

const lookupPartner = async ({ currentCompanyId, phone, gstin }) => {
  const partnerCompany = await findPartnerCompanyByIdentifiers({
    currentCompanyId,
    phone,
    gstin,
  });

  if (!partnerCompany) {
    return {
      found: false,
      partner: null,
      connectionStatus: "NONE",
      connectionId: null,
      canSendRequest: false,
      canAccept: false,
    };
  }

  const connection = await getConnectionBetween(
    currentCompanyId,
    partnerCompany._id
  );
  const rel = getRelativeConnectionState(connection, currentCompanyId);

  return {
    found: true,
    partner: formatPartnerCompany(partnerCompany),
    ...rel,
  };
};

const sendConnectionRequest = async ({
  workspaceId,
  companyId,
  userId,
  targetCompanyId,
  phone,
  gstin,
  note = "",
}) => {
  if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
    throw new ApiError(400, "Active company is required");
  }

  let targetCompany = null;
  if (targetCompanyId && mongoose.Types.ObjectId.isValid(targetCompanyId)) {
    targetCompany = await Company.findOne({
      _id: targetCompanyId,
      isDeleted: false,
    })
      .select("_id workspaceId name legalName gstin gstNumber code address phones")
      .lean();
  } else {
    targetCompany = await findPartnerCompanyByIdentifiers({
      currentCompanyId: companyId,
      phone,
      gstin,
    });
  }

  if (!targetCompany) {
    throw new ApiError(404, "No matching PharmaERP company found");
  }

  if (String(targetCompany._id) === String(companyId)) {
    throw new ApiError(400, "Cannot send an inter-company request to your own company");
  }

  const pair = canonicalPair(companyId, targetCompany._id);
  const existing = await InterCompanyConnection.findOne(pair);

  if (existing) {
    if (existing.status === INTER_COMPANY_CONNECTION_STATUS.ACCEPTED) {
      return {
        connection: existing,
        partner: formatPartnerCompany(targetCompany),
        alreadyConnected: true,
        ...getRelativeConnectionState(existing, companyId),
      };
    }

    if (existing.status === INTER_COMPANY_CONNECTION_STATUS.PENDING) {
      // Mutual handshake: if the other party had already requested us, accept immediately
      if (String(existing.recipientCompanyId) === String(companyId)) {
        existing.status = INTER_COMPANY_CONNECTION_STATUS.ACCEPTED;
        existing.respondedAt = new Date();
        existing.respondedBy = userId || null;
        await existing.save();

        return {
          connection: existing,
          partner: formatPartnerCompany(targetCompany),
          autoAccepted: true,
          ...getRelativeConnectionState(existing, companyId),
        };
      }

      return {
        connection: existing,
        partner: formatPartnerCompany(targetCompany),
        alreadyPending: true,
        ...getRelativeConnectionState(existing, companyId),
      };
    }

    // Re-open rejected request from the new sender
    existing.requestedByCompanyId = new mongoose.Types.ObjectId(companyId);
    existing.requestedByWorkspaceId = workspaceId
      ? new mongoose.Types.ObjectId(workspaceId)
      : null;
    existing.requestedByUserId = userId ? new mongoose.Types.ObjectId(userId) : null;
    existing.recipientCompanyId = targetCompany._id;
    existing.recipientWorkspaceId = targetCompany.workspaceId || null;
    existing.status = INTER_COMPANY_CONNECTION_STATUS.PENDING;
    existing.note = String(note || "").trim();
    existing.respondedAt = null;
    existing.respondedBy = null;
    await existing.save();

    return {
      connection: existing,
      partner: formatPartnerCompany(targetCompany),
      ...getRelativeConnectionState(existing, companyId),
    };
  }

  const created = await InterCompanyConnection.create({
    ...pair,
    requestedByCompanyId: new mongoose.Types.ObjectId(companyId),
    requestedByWorkspaceId: workspaceId
      ? new mongoose.Types.ObjectId(workspaceId)
      : null,
    requestedByUserId: userId ? new mongoose.Types.ObjectId(userId) : null,
    recipientCompanyId: targetCompany._id,
    recipientWorkspaceId: targetCompany.workspaceId || null,
    status: INTER_COMPANY_CONNECTION_STATUS.PENDING,
    note: String(note || "").trim(),
  });

  return {
    connection: created,
    partner: formatPartnerCompany(targetCompany),
    ...getRelativeConnectionState(created, companyId),
  };
};

const getConnectionRequests = async ({ companyId }) => {
  if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
    throw new ApiError(400, "Active company is required");
  }

  const companyObjId = new mongoose.Types.ObjectId(companyId);
  const docs = await InterCompanyConnection.find({
    $or: [{ companyAId: companyObjId }, { companyBId: companyObjId }],
  })
    .populate(
      "requestedByCompanyId",
      "_id workspaceId name legalName gstin gstNumber code address phones"
    )
    .populate(
      "recipientCompanyId",
      "_id workspaceId name legalName gstin gstNumber code address phones"
    )
    .sort({ updatedAt: -1, createdAt: -1 })
    .lean();

  const currentStr = String(companyId);
  const incoming = [];
  const outgoing = [];
  const accepted = [];

  for (const doc of docs || []) {
    const senderComp =
      doc.requestedByCompanyId && typeof doc.requestedByCompanyId === "object"
        ? doc.requestedByCompanyId
        : null;
    const receiverComp =
      doc.recipientCompanyId && typeof doc.recipientCompanyId === "object"
        ? doc.recipientCompanyId
        : null;

    const isSender =
      String(senderComp?._id || doc.requestedByCompanyId) === currentStr;
    const partnerComp = isSender ? receiverComp : senderComp;

    const item = {
      _id: doc._id,
      status: doc.status,
      note: doc.note || "",
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      respondedAt: doc.respondedAt || null,
      direction: isSender ? "OUTGOING" : "INCOMING",
      partner: formatPartnerCompany(partnerComp),
    };

    if (doc.status === INTER_COMPANY_CONNECTION_STATUS.ACCEPTED) {
      accepted.push(item);
    } else if (doc.status === INTER_COMPANY_CONNECTION_STATUS.PENDING) {
      if (isSender) outgoing.push(item);
      else incoming.push(item);
    }
  }

  return {
    incoming,
    outgoing,
    accepted,
    pendingIncomingCount: incoming.length,
  };
};

const respondToConnectionRequest = async ({
  requestId,
  companyId,
  userId,
  action,
}) => {
  if (!requestId || !mongoose.Types.ObjectId.isValid(requestId)) {
    throw new ApiError(400, "Valid request ID is required");
  }

  const connection = await InterCompanyConnection.findById(requestId);
  if (!connection) {
    throw new ApiError(404, "Inter-company connection request not found");
  }

  if (String(connection.recipientCompanyId) !== String(companyId)) {
    throw new ApiError(
      403,
      "Only the receiving company can accept or decline this request"
    );
  }

  const normalizedAction = String(action || "").trim().toUpperCase();
  if (normalizedAction !== "ACCEPT" && normalizedAction !== "REJECT") {
    throw new ApiError(400, "Action must be ACCEPT or REJECT");
  }

  connection.status =
    normalizedAction === "ACCEPT"
      ? INTER_COMPANY_CONNECTION_STATUS.ACCEPTED
      : INTER_COMPANY_CONNECTION_STATUS.REJECTED;
  connection.respondedAt = new Date();
  connection.respondedBy = userId ? new mongoose.Types.ObjectId(userId) : null;
  await connection.save();

  return {
    connection,
    ...getRelativeConnectionState(connection, companyId),
  };
};

const interCompanyService = {
  normalizePhone10,
  normalizeGstin,
  findPartnerCompanyByIdentifiers,
  getConnectionBetween,
  areCompaniesConnected,
  lookupPartner,
  sendConnectionRequest,
  getConnectionRequests,
  respondToConnectionRequest,
};

export default interCompanyService;
