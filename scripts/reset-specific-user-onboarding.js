import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prisma } from '../src/lib/prisma.js';
import { ensureEmployeeOnboardingTx } from '../src/services/onboarding.service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BACKUPS_DIR = path.resolve(__dirname, '..', 'backups');

/**
 * Explicit allowlist — strictly locked to the two target accounts.
 * No other users or tenants can ever be touched by this script.
 */
const ALLOWED_TARGET_EMAILS = Object.freeze([
  'pratik@shraddhaauromira.com',
  'pravas@shraddhaauromira.com',
]);

const ONBOARDING_NOTIFICATION_TYPES = [
  'PROFILE_CHANGE_REQUESTED',
  'PROFILE_CHANGE_APPROVED',
  'PROFILE_CHANGE_REJECTED',
  'PROFILE_SECTION_APPROVED',
  'PROFILE_APPROVED',
  'ONBOARDING_STARTED',
  'ONBOARDING_SUBMITTED_FOR_VERIFICATION',
  'ONBOARDING_VERIFIED',
  'ONBOARDING_TASK_REJECTED',
  'ONBOARDING_TASK_COMPLETED',
  'ONBOARDING_DOCUMENT_UPLOADED',
  'ONBOARDING_DOCUMENT_REVIEWED',
  'ONBOARDING_POLICY_SIGNED',
  'ONBOARDING_COMPLETED',
];

const PROFILE_RESET_FIELDS_TO_BACKUP = [
  'gender',
  'dob',
  'maritalStatus',
  'bloodGroup',
  'nationality',
  'personalEmail',
  'alternatePhone',
  'emergencyContact',
  'emergencyContactRelation',
  'emergencyContactName',
  'emergencyContactPhone',
  'pan',
  'aadhaar',
  'uan',
  'pfNumber',
  'esic',
  'presentAddressLine1',
  'presentAddressLine2',
  'presentCity',
  'presentState',
  'presentPincode',
  'permanentAddressLine1',
  'permanentAddressLine2',
  'permanentCity',
  'permanentState',
  'permanentPincode',
  'sameAsPresentAddress',
  'linkedinUrl',
  'profilePhoto',
  'profileSnaps',
  'primarySkills',
  'secondarySkills',
  'docs',
  'profileSummary',
  'verificationStatus',
  'isVerified',
  'verifiedAt',
  'verifiedBy',
  'profileApproved',
  'profileApprovedAt',
  'profileApprovedById',
  'profileApprovedByName',
  'pageApprovals',
  'onboardingStatus',
  'onboardingStartedAt',
  'onboardingCompletedAt',
];

function parseExecutionFlags(argv = []) {
  const args = new Set(argv.slice(2));
  const hasExecute = args.has('--execute');
  const hasConfirm = args.has('--confirm-onboarding-reset');

  if (hasExecute && !hasConfirm) {
    throw new Error(
      'SAFETY ABORT: "--execute" requires confirmation flag "--confirm-onboarding-reset". No changes were made.'
    );
  }
  if (!hasExecute && hasConfirm) {
    throw new Error(
      'SAFETY ABORT: "--confirm-onboarding-reset" requires "--execute". No changes were made.'
    );
  }

  return {
    executeMode: hasExecute && hasConfirm,
  };
}

function buildNotificationWhere(user, onboardingId, changeRequestIds) {
  return {
    tenantId: user.tenantId,
    OR: [
      {
        entityType: 'ONBOARDING',
        entityId: { in: [onboardingId, user.id].filter(Boolean) },
      },
      {
        entityType: 'PROFILE',
        entityId: { in: [user.id, ...changeRequestIds] },
      },
      {
        senderId: user.id,
        type: { in: ONBOARDING_NOTIFICATION_TYPES },
      },
      {
        recipientId: user.id,
        type: { in: ONBOARDING_NOTIFICATION_TYPES },
      },
    ],
  };
}

async function inspectTargetUser(email) {
  const user = await prisma.tenantUser.findFirst({
    where: { email: { equals: email, mode: 'insensitive' }, isDeleted: false },
    include: {
      tenant: { select: { id: true, companyName: true, domainName: true } },
      bankDetails: true,
      workHistory: true,
      educations: true,
      nominees: true,
      certifications: true,
      skillEntries: true,
      changeRequests: true,
      onboarding: {
        include: {
          tasks: true,
          documents: true,
          auditLogs: true,
        },
      },
    },
  });

  if (!user) return null;

  // Strict allowlist verification on resolved DB email
  if (!ALLOWED_TARGET_EMAILS.includes(String(user.email || '').trim().toLowerCase())) {
    throw new Error(`CRITICAL SAFETY ABORT: Resolved user email "${user.email}" is not in allowlist.`);
  }

  const changeRequestIds = (user.changeRequests || []).map((r) => r.id);
  const onboardingId = user.onboarding?.id || null;
  const notifWhere = buildNotificationWhere(user, onboardingId, changeRequestIds);
  const notifications = await prisma.notification.findMany({ where: notifWhere });

  // Count preserved unrelated entities for verification baseline
  const [leaveRequestsCount, tasksCount, goalAssignmentsCount] = await Promise.all([
    prisma.leaveRequest.count({ where: { tenantId: user.tenantId, employeeId: user.id } }),
    prisma.task.count({ where: { tenantId: user.tenantId, employeeId: user.id } }),
    prisma.goalAssignment.count({ where: { tenantId: user.tenantId, employeeId: user.id } }),
  ]);

  const populatedResetFields = PROFILE_RESET_FIELDS_TO_BACKUP.filter((k) => {
    const val = user[k];
    if (Array.isArray(val)) return val.length > 0;
    if (typeof val === 'boolean') return val === true;
    return val !== null && val !== undefined && val !== '' && k !== 'onboardingStatus' && k !== 'verificationStatus';
  });

  return {
    user,
    notifications,
    notifWhere,
    populatedResetFields,
    preservedBaseline: {
      leaveRequestsCount,
      tasksCount,
      goalAssignmentsCount,
    },
  };
}

function summarizeSnapshot(record) {
  const { user, notifications, populatedResetFields, preservedBaseline } = record;
  return {
    userId: user.id,
    email: user.email,
    name: user.name,
    employeeId: user.employeeId || null,
    tenantId: user.tenantId,
    companyName: user.tenant?.companyName || null,
    role: user.role,
    accountStatus: user.status,
    currentOnboardingStatus: user.onboardingStatus,
    affectedCounts: {
      onboarding_audit_logs: user.onboarding?.auditLogs?.length || 0,
      onboarding_documents: user.onboarding?.documents?.length || 0,
      onboarding_tasks: user.onboarding?.tasks?.length || 0,
      employee_onboardings: user.onboarding ? 1 : 0,
      profile_change_requests: user.changeRequests?.length || 0,
      bank_details: user.bankDetails ? 1 : 0,
      employee_nominees: user.nominees?.length || 0,
      employee_educations: user.educations?.length || 0,
      employee_certifications: user.certifications?.length || 0,
      work_histories: user.workHistory?.length || 0,
      employee_skills: user.skillEntries?.length || 0,
      notifications: notifications.length,
      tenant_user_onboarding_fields_populated: populatedResetFields.length,
    },
    populatedResetFields,
    preservedBaseline,
  };
}

function writeBackupFile(records) {
  fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(BACKUPS_DIR, `onboarding-reset-backup-${stamp}.json`);

  const payload = {
    createdAt: new Date().toISOString(),
    allowlist: ALLOWED_TARGET_EMAILS,
    users: records.map(({ user, notifications }) => {
      const profileFieldBackup = {};
      for (const field of PROFILE_RESET_FIELDS_TO_BACKUP) {
        profileFieldBackup[field] = user[field];
      }
      return {
        identity: {
          id: user.id,
          tenantId: user.tenantId,
          email: user.email,
          name: user.name,
          role: user.role,
          status: user.status,
          employeeId: user.employeeId,
        },
        tenantUserResetFields: profileFieldBackup,
        onboarding: user.onboarding,
        changeRequests: user.changeRequests,
        bankDetails: user.bankDetails,
        nominees: user.nominees,
        educations: user.educations,
        certifications: user.certifications,
        workHistory: user.workHistory,
        skillEntries: user.skillEntries,
        notifications,
      };
    }),
  };

  fs.writeFileSync(backupPath, JSON.stringify(payload, null, 2), 'utf8');
  return backupPath;
}

async function resetSingleUserTx(tx, record) {
  const { user, notifWhere } = record;
  const userId = user.id;
  const tenantId = user.tenantId;
  const onboardingId = user.onboarding?.id || null;

  const counts = {};

  // 1. Notifications tied exclusively to onboarding / profile reviews for this user
  const delNotifs = await tx.notification.deleteMany({ where: notifWhere });
  counts.notifications = delNotifs.count;

  // 2. Pending & historical Profile Change Requests for this user
  const delChangeReqs = await tx.profileChangeRequest.deleteMany({
    where: { tenantId, employeeId: userId },
  });
  counts.profile_change_requests = delChangeReqs.count;

  // 3. Onboarding children in strict dependency order -> EmployeeOnboarding
  if (onboardingId) {
    const delAudit = await tx.onboardingAuditLog.deleteMany({
      where: { tenantId, onboardingId },
    });
    const delDocs = await tx.onboardingDocument.deleteMany({
      where: { tenantId, onboardingId },
    });
    const delTasks = await tx.onboardingTask.deleteMany({
      where: { tenantId, onboardingId },
    });
    const delOnboarding = await tx.employeeOnboarding.deleteMany({
      where: { id: onboardingId, tenantId, employeeId: userId },
    });
    counts.onboarding_audit_logs = delAudit.count;
    counts.onboarding_documents = delDocs.count;
    counts.onboarding_tasks = delTasks.count;
    counts.employee_onboardings = delOnboarding.count;
  } else {
    counts.onboarding_audit_logs = 0;
    counts.onboarding_documents = 0;
    counts.onboarding_tasks = 0;
    counts.employee_onboardings = 0;
  }

  // 4. Child profile submission tables
  counts.bank_details = (await tx.bankDetails.deleteMany({ where: { userId } })).count;
  counts.employee_nominees = (await tx.employeeNominee.deleteMany({ where: { tenantId, userId } })).count;
  counts.employee_educations = (await tx.employeeEducation.deleteMany({ where: { userId } })).count;
  counts.employee_certifications = (await tx.employeeCertification.deleteMany({ where: { tenantId, userId } })).count;
  counts.work_histories = (await tx.workHistory.deleteMany({ where: { userId } })).count;
  counts.employee_skills = (await tx.employeeSkill.deleteMany({ where: { tenantId, userId } })).count;

  // 5. Reset ONLY onboarding-populated profile & verification fields on TenantUser.
  //    Account identity (id, tenantId, email, passwordHash, name, role, status,
  //    employeeId, department, designation, empType, joinDate, managerId) is preserved.
  const now = new Date();
  await tx.tenantUser.update({
    where: { id: userId },
    data: {
      gender: null,
      dob: null,
      maritalStatus: null,
      bloodGroup: null,
      nationality: null,
      personalEmail: null,
      alternatePhone: null,
      emergencyContact: null,
      emergencyContactRelation: null,
      emergencyContactName: null,
      emergencyContactPhone: null,
      pan: null,
      aadhaar: null,
      uan: null,
      pfNumber: null,
      esic: null,
      presentAddressLine1: null,
      presentAddressLine2: null,
      presentCity: null,
      presentState: null,
      presentPincode: null,
      permanentAddressLine1: null,
      permanentAddressLine2: null,
      permanentCity: null,
      permanentState: null,
      permanentPincode: null,
      sameAsPresentAddress: false,
      linkedinUrl: null,
      profilePhoto: null,
      profileSnaps: null,
      primarySkills: [],
      secondarySkills: [],
      docs: null,
      profileSummary: null,
      verificationStatus: 'UNVERIFIED',
      isVerified: false,
      verifiedAt: null,
      verifiedBy: null,
      profileApproved: false,
      profileApprovedAt: null,
      profileApprovedById: null,
      profileApprovedByName: null,
      pageApprovals: null,
      onboardingStatus: 'PENDING',
      onboardingStartedAt: now,
      onboardingCompletedAt: null,
    },
  });
  counts.tenant_users_reset = 1;

  // 6. Initialize a clean fresh 0/6 PENDING onboarding checklist so the user can restart from scratch
  const freshOnboarding = await ensureEmployeeOnboardingTx(tx, {
    tenantId,
    employeeId: userId,
    joiningDate: user.joinDate || now,
    actor: null,
  });

  return {
    email: user.email,
    userId,
    tenantId,
    counts,
    newOnboardingId: freshOnboarding.id,
  };
}

async function verifyPostReset(summaryBefore) {
  const checks = [];
  for (const prev of summaryBefore) {
    const u = await prisma.tenantUser.findUnique({
      where: { id: prev.userId },
      include: {
        bankDetails: true,
        workHistory: true,
        educations: true,
        nominees: true,
        certifications: true,
        skillEntries: true,
        changeRequests: true,
        onboarding: {
          include: { tasks: true, documents: true, auditLogs: true },
        },
      },
    });
    if (!u) {
      throw new Error(`VERIFICATION FAILED: User account missing after reset for ${prev.email}`);
    }

    const [leaveRequestsCount, tasksCount, goalAssignmentsCount] = await Promise.all([
      prisma.leaveRequest.count({ where: { tenantId: u.tenantId, employeeId: u.id } }),
      prisma.task.count({ where: { tenantId: u.tenantId, employeeId: u.id } }),
      prisma.goalAssignment.count({ where: { tenantId: u.tenantId, employeeId: u.id } }),
    ]);

    const verified = {
      email: u.email,
      accountPreserved: u.id === prev.userId && u.tenantId === prev.tenantId && u.role === prev.role && Boolean(u.passwordHash),
      onboardingStatus: u.onboardingStatus,
      verificationStatus: u.verificationStatus,
      isVerified: u.isVerified,
      profileApproved: u.profileApproved,
      pageApprovals: u.pageApprovals,
      profileFieldsCleared: !u.gender && !u.dob && !u.maritalStatus && !u.bloodGroup && !u.nationality && !u.pan && !u.aadhaar,
      childCountsZero:
        !u.bankDetails &&
        u.workHistory.length === 0 &&
        u.educations.length === 0 &&
        u.nominees.length === 0 &&
        u.certifications.length === 0 &&
        u.skillEntries.length === 0 &&
        u.changeRequests.length === 0,
      freshOnboardingState: u.onboarding
        ? {
            id: u.onboarding.id,
            overallStatus: u.onboarding.overallStatus,
            progressPercent: u.onboarding.progressPercent,
            tasksCount: u.onboarding.tasks.length,
            allTasksPending: u.onboarding.tasks.every((t) => t.status === 'PENDING'),
          }
        : null,
      unrelatedPreserved:
        leaveRequestsCount === prev.preservedBaseline.leaveRequestsCount &&
        tasksCount === prev.preservedBaseline.tasksCount &&
        goalAssignmentsCount === prev.preservedBaseline.goalAssignmentsCount,
    };

    const ok =
      verified.accountPreserved &&
      verified.onboardingStatus === 'PENDING' &&
      verified.verificationStatus === 'UNVERIFIED' &&
      verified.isVerified === false &&
      verified.profileApproved === false &&
      verified.pageApprovals === null &&
      verified.profileFieldsCleared &&
      verified.childCountsZero &&
      verified.freshOnboardingState?.overallStatus === 'PENDING' &&
      verified.freshOnboardingState?.progressPercent === 0 &&
      verified.freshOnboardingState?.allTasksPending &&
      verified.unrelatedPreserved;

    if (!ok) {
      throw new Error(`POST-RESET VERIFICATION FAILED for ${u.email}: ${JSON.stringify(verified)}`);
    }

    checks.push(verified);
  }
  return checks;
}

async function main() {
  const { executeMode } = parseExecutionFlags(process.argv);

  console.log('================================================================');
  console.log('KARYAM EMPLOYEE ONBOARDING RESET UTILITY');
  console.log(`MODE: ${executeMode ? 'LIVE EXECUTE (TRANSACTIONAL WRITE)' : 'DRY RUN (READ-ONLY PREVIEW)'}`);
  console.log(`ALLOWLIST: ${ALLOWED_TARGET_EMAILS.join(', ')}`);
  console.log('================================================================\n');

  const records = [];
  const missing = [];
  for (const email of ALLOWED_TARGET_EMAILS) {
    const rec = await inspectTargetUser(email);
    if (!rec) missing.push(email);
    else records.push(rec);
  }

  if (missing.length > 0) {
    throw new Error(`ABORTED: Target account(s) not found: ${missing.join(', ')}`);
  }

  const summaries = records.map(summarizeSnapshot);

  console.log('Affected Users & Record Summary:\n');
  for (const s of summaries) {
    console.log(`- User: ${s.name} <${s.email}>`);
    console.log(`  userId            : ${s.userId}`);
    console.log(`  employeeId        : ${s.employeeId || '(null)'}`);
    console.log(`  tenantId          : ${s.tenantId} (${s.companyName || 'N/A'})`);
    console.log(`  role / status     : ${s.role} / ${s.accountStatus}`);
    console.log(`  onboardingStatus  : ${s.currentOnboardingStatus}`);
    console.log('  Affected Tables:');
    for (const [tableName, count] of Object.entries(s.affectedCounts)) {
      console.log(`    - ${tableName.padEnd(40)} : ${count}`);
    }
    if (s.populatedResetFields.length > 0) {
      console.log(`  Populated Onboarding Fields on TenantUser (${s.populatedResetFields.length}):`);
      console.log(`    ${s.populatedResetFields.join(', ')}`);
    }
    console.log('  Preserved Unrelated Records:');
    console.log(
      `    leaveRequests=${s.preservedBaseline.leaveRequestsCount}, tasks=${s.preservedBaseline.tasksCount}, goalAssignments=${s.preservedBaseline.goalAssignmentsCount}\n`
    );
  }

  if (!executeMode) {
    console.log('DRY RUN COMPLETE — Zero database changes were made.');
    console.log('To execute reset, run:');
    console.log('  node scripts/reset-specific-user-onboarding.js --execute --confirm-onboarding-reset\n');
    return;
  }

  const backupPath = writeBackupFile(records);
  console.log(`Backup snapshot saved to: ${backupPath}\n`);

  const txResults = await prisma.$transaction(async (tx) => {
    const out = [];
    for (const rec of records) {
      out.push(await resetSingleUserTx(tx, rec));
    }
    return out;
  });

  console.log('Transaction committed. Deleted & Reset Counts:\n');
  for (const res of txResults) {
    console.log(`- ${res.email} (userId=${res.userId}, newOnboardingId=${res.newOnboardingId}):`);
    for (const [k, v] of Object.entries(res.counts)) {
      console.log(`    ${k.padEnd(32)}: ${v}`);
    }
  }

  const verification = await verifyPostReset(summaries);
  console.log('\nPost-Reset Verification PASSED:\n');
  console.log(JSON.stringify(verification, null, 2));
}

main()
  .catch((err) => {
    console.error('\nERROR:', err.message || err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
