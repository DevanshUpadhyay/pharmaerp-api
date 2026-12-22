import ApiError from "../../../utils/ApiError.js";
import sequenceCounterService from "../../finance/shared/sequenceCounter.service.js";
import branchRepository from "../../organization/branches/repositories/branch.repository.js";
import WorkspaceMember from "../../organization/workspaces/models/workspaceMember.model.js";
import User from "../../core/users/models/user.model.js";
import MemberAccess from "../../core/access-control/models/memberAccess.model.js";
import employeeRepository from "../repositories/employee.repository.js";
import {
  EMPLOYEE_CODE_PREFIX,
  EMPLOYEE_DESIGNATION,
  EMPLOYEE_STATUS,
  ROLE_TO_SUGGESTED_DESIGNATION,
  SALARY_CYCLE,
  SALARY_PAYMENT_PREFERENCE,
} from "../constants/employee.constant.js";

const toNullableString = (value) => {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed ? trimmed : null;
};

const toCleanString = (value) => {
  if (value === undefined || value === null) return "";
  return String(value).trim();
};

const isMaskedValue = (value) => typeof value === "string" && value.includes("••••");

const maskTrailing4 = (value, bulletCount = 4) => {
  const clean = toCleanString(value);
  if (!clean) return "";
  const bullets = "•".repeat(bulletCount);
  if (clean.length <= 4) return bullets;
  return `${bullets} ${clean.slice(-4)}`;
};

const sanitizeBankDetails = (bank = {}, existingBank = {}, canViewSensitivePayout = true) => {
  const nextAccountNumber =
    !canViewSensitivePayout && isMaskedValue(bank.accountNumber)
      ? toCleanString(existingBank?.accountNumber)
      : toCleanString(bank.accountNumber);

  return {
    accountHolderName: toCleanString(bank.accountHolderName),
    bankName: toCleanString(bank.bankName),
    accountNumber: nextAccountNumber,
    ifscCode: toCleanString(bank.ifscCode).toUpperCase(),
    branchName: toCleanString(bank.branchName),
  };
};

const sanitizeEmployeeForResponse = (employeeDoc, { canViewSensitivePayout = true } = {}) => {
  if (!employeeDoc) return null;
  const plain =
    typeof employeeDoc.toObject === "function"
      ? employeeDoc.toObject({ virtuals: false })
      : { ...employeeDoc };

  if (!canViewSensitivePayout) {
    if (plain.salaryConfig?.bankDetails?.accountNumber) {
      plain.salaryConfig = {
        ...plain.salaryConfig,
        bankDetails: {
          ...plain.salaryConfig.bankDetails,
          accountNumber: maskTrailing4(plain.salaryConfig.bankDetails.accountNumber, 4),
          isMasked: true,
        },
      };
    }
    if (plain.panNumber) {
      plain.panNumber = maskTrailing4(plain.panNumber, 5);
    }
  }

  return plain;
};

const assertStoreBranchPermission = (ctx, targetBranchId, message) => {
  if (!ctx?.isStoreLevel) return;
  if (!ctx.branchId) {
    throw new ApiError(400, "Active store branch context is required");
  }
  if (targetBranchId && String(targetBranchId) !== String(ctx.branchId)) {
    throw new ApiError(
      403,
      message || "Store-level users can only manage employees of their active branch"
    );
  }
};

const resolveBranchAndCompany = async (workspaceId, requestedCompanyId, resolvedBranchId) => {
  if (!resolvedBranchId) {
    throw new ApiError(400, "Branch is required to assign an employee");
  }

  const branch = await branchRepository.findBranchById(resolvedBranchId);
  if (!branch || String(branch.workspaceId) !== String(workspaceId)) {
    throw new ApiError(404, "Selected branch was not found in this workspace");
  }

  if (
    requestedCompanyId &&
    requestedCompanyId !== "all" &&
    String(branch.companyId) !== String(requestedCompanyId)
  ) {
    throw new ApiError(403, "Selected branch does not belong to the active company");
  }

  return {
    branch,
    companyId: branch.companyId,
    branchId: branch._id,
  };
};

const resolveErpUserLink = async ({
  workspaceId,
  workspaceMemberId,
  userId,
  excludeEmployeeId = null,
}) => {
  const cleanMemberId = toNullableString(workspaceMemberId);
  const cleanUserId = toNullableString(userId);

  if (!cleanMemberId && !cleanUserId) {
    return {
      hasErpAccess: false,
      userId: null,
      workspaceMemberId: null,
      linkedUser: null,
    };
  }

  const memberQuery = {
    workspaceId,
    status: { $ne: "removed" },
  };
  if (cleanMemberId) memberQuery._id = cleanMemberId;
  else memberQuery.userId = cleanUserId;

  const member = await WorkspaceMember.findOne(memberQuery).lean();
  if (!member) {
    throw new ApiError(404, "Selected ERP workspace member was not found");
  }

  const user = await User.findOne({ _id: member.userId, isDeleted: { $ne: true } })
    .select("fullName email phone userCode isActive")
    .lean();
  if (!user) {
    throw new ApiError(404, "Linked ERP user account was not found");
  }

  const alreadyLinked = await employeeRepository.findByUserInWorkspace(
    workspaceId,
    member.userId,
    excludeEmployeeId
  );
  if (alreadyLinked) {
    throw new ApiError(
      409,
      `This ERP user is already linked to employee ${alreadyLinked.fullName} (${alreadyLinked.employeeCode})`
    );
  }

  return {
    hasErpAccess: true,
    userId: member.userId,
    workspaceMemberId: member._id,
    linkedUser: user,
  };
};

const createEmployee = async (workspaceId, companyId, userId, payload, ctx = {}) => {
  if (ctx.isStoreLevel) {
    assertStoreBranchPermission(
      ctx,
      payload.branchId,
      "Store-level users can only create employees in their active branch"
    );
  }

  const effectiveBranchId = ctx.isStoreLevel
    ? ctx.branchId
    : payload.branchId || ctx.branchId || null;

  const { companyId: resolvedCompanyId, branchId: resolvedBranchId } =
    await resolveBranchAndCompany(workspaceId, payload.companyId || companyId, effectiveBranchId);

  const erpLink = await resolveErpUserLink({
    workspaceId,
    workspaceMemberId: payload.workspaceMemberId,
    userId: payload.userId,
  });

  const employeeCode = await sequenceCounterService.generateFormattedNumber(
    resolvedCompanyId,
    "EMPLOYEE",
    EMPLOYEE_CODE_PREFIX,
    { padLength: 5 }
  );

  const salaryConfigInput = payload.salaryConfig || {};
  const created = await employeeRepository.createEmployee({
    workspaceId,
    companyId: resolvedCompanyId,
    branchId: resolvedBranchId,
    employeeCode,
    hasErpAccess: erpLink.hasErpAccess,
    userId: erpLink.userId,
    workspaceMemberId: erpLink.workspaceMemberId,

    fullName: toCleanString(payload.fullName),
    gender: toNullableString(payload.gender),
    dateOfBirth: payload.dateOfBirth || null,
    phone: toNullableString(payload.phone) || toNullableString(erpLink.linkedUser?.phone) || null,
    alternatePhone: toNullableString(payload.alternatePhone),
    email:
      toNullableString(payload.email)?.toLowerCase() ||
      toNullableString(erpLink.linkedUser?.email)?.toLowerCase() ||
      null,

    address: {
      addressLine1: toCleanString(payload.address?.addressLine1),
      addressLine2: toCleanString(payload.address?.addressLine2),
      city: toCleanString(payload.address?.city),
      state: toCleanString(payload.address?.state),
      pincode: toCleanString(payload.address?.pincode),
    },

    designation: toNullableString(payload.designation)?.toLowerCase() || EMPLOYEE_DESIGNATION.HELPER,
    employmentType: payload.employmentType || "full_time",

    panNumber: toNullableString(payload.panNumber)?.toUpperCase() || null,
    aadhaarLast4: toNullableString(payload.aadhaarLast4),
    salaryConfig: {
      salaryCycle: salaryConfigInput.salaryCycle || SALARY_CYCLE.MONTHLY,
      baseSalary: Number(salaryConfigInput.baseSalary) || 0,
      defaultPaymentPreference:
        salaryConfigInput.defaultPaymentPreference || SALARY_PAYMENT_PREFERENCE.CASH,
      upiId: toCleanString(salaryConfigInput.upiId),
      bankDetails: sanitizeBankDetails(salaryConfigInput.bankDetails, {}, true),
    },

    notes: toCleanString(payload.notes),
    status: payload.status || EMPLOYEE_STATUS.ACTIVE,
    createdBy: userId,
    updatedBy: userId,
  });

  const populated = await employeeRepository.findById(created._id, workspaceId, resolvedCompanyId);
  return sanitizeEmployeeForResponse(populated, {
    canViewSensitivePayout: ctx.canViewSensitivePayout !== false,
  });
};

const listEmployees = async (workspaceId, companyId, query = {}, ctx = {}) => {
  if (ctx.isStoreLevel && query.branchId && query.branchId !== "all") {
    assertStoreBranchPermission(
      ctx,
      query.branchId,
      "Store-level users cannot view employees of another branch"
    );
  }

  const effectiveCompanyId =
    query.companyId && query.companyId !== "all" ? query.companyId : companyId;

  const effectiveFilters = {
    ...query,
    branchId: ctx.isStoreLevel ? ctx.branchId : query.branchId,
  };

  if (ctx.isStoreLevel && !effectiveFilters.branchId) {
    throw new ApiError(400, "Active store branch context is required");
  }

  const result = await employeeRepository.listEmployees(
    workspaceId,
    effectiveCompanyId,
    effectiveFilters
  );

  return {
    ...result,
    employees: result.employees.map((emp) =>
      sanitizeEmployeeForResponse(emp, {
        canViewSensitivePayout: ctx.canViewSensitivePayout !== false,
      })
    ),
  };
};

const getEmployeeById = async (employeeId, workspaceId, companyId, ctx = {}) => {
  const employee = await employeeRepository.findById(employeeId, workspaceId, companyId);
  if (!employee) {
    throw new ApiError(404, "Employee not found");
  }

  const empBranchId = employee.branchId?._id || employee.branchId;
  assertStoreBranchPermission(
    ctx,
    empBranchId,
    "Store-level users cannot view employees from another branch"
  );

  const salaryStats = await employeeRepository.getEmployeeSalaryStats(workspaceId, employee._id);
  const safeEmployee = sanitizeEmployeeForResponse(employee, {
    canViewSensitivePayout: ctx.canViewSensitivePayout !== false,
  });

  return {
    ...safeEmployee,
    salaryStats,
  };
};

const updateEmployee = async (employeeId, workspaceId, companyId, userId, payload, ctx = {}) => {
  const employee = await employeeRepository.findById(employeeId, workspaceId, companyId, {
    raw: true,
  });
  if (!employee) {
    throw new ApiError(404, "Employee not found");
  }

  assertStoreBranchPermission(
    ctx,
    employee.branchId,
    "Store-level users cannot edit employees of another branch"
  );

  if (payload.branchId && String(payload.branchId) !== String(employee.branchId)) {
    assertStoreBranchPermission(
      ctx,
      payload.branchId,
      "Only Business-level users can transfer an employee to another branch"
    );

    const branchCheck = await resolveBranchAndCompany(
      workspaceId,
      companyId || employee.companyId,
      payload.branchId
    );
    employee.branchId = branchCheck.branchId;
    employee.companyId = branchCheck.companyId;
  }

  const hasErpLinkUpdate =
    payload.workspaceMemberId !== undefined || payload.userId !== undefined;
  if (hasErpLinkUpdate) {
    const erpLink = await resolveErpUserLink({
      workspaceId,
      workspaceMemberId: payload.workspaceMemberId,
      userId: payload.userId,
      excludeEmployeeId: employee._id,
    });
    employee.hasErpAccess = erpLink.hasErpAccess;
    employee.userId = erpLink.userId;
    employee.workspaceMemberId = erpLink.workspaceMemberId;
  }

  const scalarFields = ["fullName", "employmentType", "notes", "status"];
  for (const field of scalarFields) {
    if (payload[field] !== undefined) {
      employee[field] =
        field === "fullName" || field === "notes"
          ? toCleanString(payload[field])
          : payload[field];
    }
  }

  if (payload.designation !== undefined) {
    employee.designation =
      toNullableString(payload.designation)?.toLowerCase() || EMPLOYEE_DESIGNATION.HELPER;
  }
  if (payload.gender !== undefined) employee.gender = toNullableString(payload.gender);
  if (payload.dateOfBirth !== undefined) employee.dateOfBirth = payload.dateOfBirth || null;
  if (payload.phone !== undefined) employee.phone = toNullableString(payload.phone);
  if (payload.alternatePhone !== undefined) {
    employee.alternatePhone = toNullableString(payload.alternatePhone);
  }
  if (payload.email !== undefined) {
    employee.email = toNullableString(payload.email)?.toLowerCase() || null;
  }
  if (payload.aadhaarLast4 !== undefined) {
    employee.aadhaarLast4 = toNullableString(payload.aadhaarLast4);
  }

  const canViewSensitivePayout = ctx.canViewSensitivePayout !== false;
  if (payload.panNumber !== undefined) {
    if (canViewSensitivePayout || !isMaskedValue(payload.panNumber)) {
      employee.panNumber = toNullableString(payload.panNumber)?.toUpperCase() || null;
    }
  }

  if (payload.address !== undefined) {
    employee.address = {
      addressLine1: toCleanString(payload.address?.addressLine1),
      addressLine2: toCleanString(payload.address?.addressLine2),
      city: toCleanString(payload.address?.city),
      state: toCleanString(payload.address?.state),
      pincode: toCleanString(payload.address?.pincode),
    };
  }

  if (payload.salaryConfig !== undefined) {
    const existingConfig = employee.salaryConfig || {};
    const nextConfig = payload.salaryConfig || {};
    employee.salaryConfig = {
      salaryCycle: nextConfig.salaryCycle || existingConfig.salaryCycle || SALARY_CYCLE.MONTHLY,
      baseSalary:
        nextConfig.baseSalary !== undefined
          ? Number(nextConfig.baseSalary) || 0
          : existingConfig.baseSalary || 0,
      defaultPaymentPreference:
        nextConfig.defaultPaymentPreference ||
        existingConfig.defaultPaymentPreference ||
        SALARY_PAYMENT_PREFERENCE.CASH,
      upiId:
        nextConfig.upiId !== undefined
          ? toCleanString(nextConfig.upiId)
          : toCleanString(existingConfig.upiId),
      bankDetails:
        nextConfig.bankDetails !== undefined
          ? sanitizeBankDetails(
              nextConfig.bankDetails,
              existingConfig.bankDetails,
              canViewSensitivePayout
            )
          : existingConfig.bankDetails || {},
    };
  }

  employee.updatedBy = userId;
  await employeeRepository.saveEmployee(employee);

  return getEmployeeById(employee._id, workspaceId, employee.companyId, ctx);
};

const updateEmployeeStatus = async (
  employeeId,
  workspaceId,
  companyId,
  userId,
  { status },
  ctx = {}
) => {
  const employee = await employeeRepository.findById(employeeId, workspaceId, companyId, {
    raw: true,
  });
  if (!employee) {
    throw new ApiError(404, "Employee not found");
  }

  assertStoreBranchPermission(
    ctx,
    employee.branchId,
    "Store-level users cannot change status of employees from another branch"
  );

  employee.status = status;

  employee.updatedBy = userId;
  await employeeRepository.saveEmployee(employee);

  return getEmployeeById(employee._id, workspaceId, employee.companyId, ctx);
};

const deleteEmployee = async (employeeId, workspaceId, companyId, userId, ctx = {}) => {
  if (ctx.isStoreLevel) {
    throw new ApiError(403, "Only Business-level users can delete employees");
  }

  const employee = await employeeRepository.findById(employeeId, workspaceId, companyId, {
    raw: true,
  });
  if (!employee) {
    throw new ApiError(404, "Employee not found");
  }

  if (Number(employee.advanceBalance || 0) > 0.01) {
    throw new ApiError(
      409,
      `Cannot delete ${employee.fullName} because they still hold an unrecovered salary advance of ₹${Number(
        employee.advanceBalance
      ).toFixed(2)}. Please settle/recover the advance or mark them inactive/resigned.`
    );
  }

  const unpaidSalaryCount = await employeeRepository.findUnpaidSalaryExpenseCount(
    workspaceId,
    employee._id
  );
  if (unpaidSalaryCount > 0) {
    throw new ApiError(
      409,
      `Cannot delete ${employee.fullName} because they have ${unpaidSalaryCount} unpaid salary voucher(s). Please pay or cancel them first, or mark the employee resigned.`
    );
  }

  employee.isDeleted = true;
  employee.deletedAt = new Date();
  employee.deletedBy = userId;
  employee.updatedBy = userId;
  await employeeRepository.saveEmployee(employee);

  return { _id: employee._id, employeeCode: employee.employeeCode };
};

const getLinkableUsers = async (workspaceId, companyId, filters = {}, ctx = {}) => {
  if (ctx.isStoreLevel && filters.branchId && filters.branchId !== "all") {
    assertStoreBranchPermission(ctx, filters.branchId);
  }

  const targetBranchId = ctx.isStoreLevel
    ? ctx.branchId
    : filters.branchId && filters.branchId !== "all"
      ? filters.branchId
      : null;

  const targetCompanyId =
    filters.companyId && filters.companyId !== "all" ? filters.companyId : companyId;

  const [members, accessRows, linkedUserIds] = await Promise.all([
    WorkspaceMember.find({ workspaceId, status: "active" })
      .populate("userId", "fullName email phone userCode isActive isDeleted")
      .populate("roleId", "name code")
      .lean(),
    MemberAccess.find({ workspaceId }).lean(),
    employeeRepository.findLinkedUserIdsInWorkspace(workspaceId, filters.excludeEmployeeId || null),
  ]);

  const linkedUserSet = new Set(linkedUserIds);
  const accessByMemberId = new Map(
    accessRows.map((row) => [String(row.workspaceMemberId), row])
  );

  const searchLower = toCleanString(filters.search).toLowerCase();

  const candidates = [];
  for (const member of members) {
    const user = member.userId;
    if (!user || user.isDeleted || user.isActive === false) continue;
    if (linkedUserSet.has(String(user._id))) continue;

    const access = accessByMemberId.get(String(member._id)) || null;
    if (!member.isOwner && access) {
      if (targetCompanyId && targetCompanyId !== "all" && !access.accessAllCompanies) {
        const hasCompany = (access.companyIds || []).some(
          (cid) => String(cid) === String(targetCompanyId)
        );
        if (!hasCompany) continue;
      }

      if (targetBranchId && !access.accessAllBranches) {
        const inBranchIds = (access.branchIds || []).some(
          (bid) => String(bid) === String(targetBranchId)
        );
        const inBranchRoleAccess = (access.branchRoleAccess || []).some(
          (entry) => String(entry?.branchId) === String(targetBranchId)
        );
        if (!inBranchIds && !inBranchRoleAccess) continue;
      }
    }

    const roleCode = String(member.roleId?.code || "").toLowerCase();
    const roleName = member.roleId?.name || (member.isOwner ? "Owner" : "Member");

    if (searchLower) {
      const hay = `${user.fullName || ""} ${user.email || ""} ${user.phone || ""} ${
        user.userCode || ""
      } ${roleName}`.toLowerCase();
      if (!hay.includes(searchLower)) continue;
    }

    candidates.push({
      workspaceMemberId: member._id,
      userId: user._id,
      fullName: user.fullName || "",
      phone: user.phone || "",
      email: user.email || "",
      userCode: user.userCode || "",
      roleName,
      roleCode,
      isOwner: Boolean(member.isOwner),
      suggestedDesignation:
        ROLE_TO_SUGGESTED_DESIGNATION[roleCode] || EMPLOYEE_DESIGNATION.OTHER,
    });
  }

  return candidates.sort((a, b) => a.fullName.localeCompare(b.fullName));
};

export default {
  createEmployee,
  listEmployees,
  getEmployeeById,
  updateEmployee,
  updateEmployeeStatus,
  deleteEmployee,
  getLinkableUsers,
};
