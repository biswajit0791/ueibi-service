import { z } from 'zod';
import path from 'node:path';

export const POLICY_ALLOWED_ATTACHMENT_EXTS = new Set(['.pdf', '.docx']);
export const POLICY_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024; // 25 MB

export function isDateInPast(dateStr) {
  if (!dateStr) return false;
  let dYear, dMonth, dDay;
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    const parts = dateStr.split('-');
    dYear = parseInt(parts[0], 10);
    dMonth = parseInt(parts[1], 10) - 1;
    dDay = parseInt(parts[2], 10);
  } else {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return false;
    dYear = d.getFullYear();
    dMonth = d.getMonth();
    dDay = d.getDate();
  }
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const targetEndOfDay = new Date(dYear, dMonth, dDay, 23, 59, 59, 999);
  return targetEndOfDay < today;
}

export function normalizeVersionLabel(raw) {
  if (raw === undefined || raw === null) return '';
  const cleaned = String(raw).trim().toLowerCase();
  if (!cleaned) return '';
  const stripped = cleaned.startsWith('v') ? cleaned.slice(1).trim() : cleaned;
  if (!/^\d+(?:\.\d+){0,2}$/.test(stripped)) return '';
  if (/^\d+$/.test(stripped)) return `v${stripped}.0`;
  return `v${stripped}`;
}

function hasAllowedAttachmentExt(nameOrUrl) {
  if (!nameOrUrl) return true;
  const cleanPath = String(nameOrUrl).split('?')[0].split('#')[0];
  const ext = path.extname(cleanPath).toLowerCase();
  return POLICY_ALLOWED_ATTACHMENT_EXTS.has(ext);
}

export const createPolicySchema = z
  .object({
    name: z.string().trim().max(200, 'Name cannot exceed 200 characters').optional(),
    title: z.string().trim().max(200, 'Name cannot exceed 200 characters').optional(),
    version: z.string().trim().max(30, 'Version is too long').optional(),
    versionString: z.string().trim().max(30).optional(),
    content: z.string().trim().min(1, 'Full Policy Text Document is required'),
    category: z.string().trim().min(1, 'Category is required').max(100),
    description: z.string().optional().nullable(),
    status: z.enum(['DRAFT', 'PUBLISHED']).default('PUBLISHED'),
    pdfUrl: z.string().optional().nullable(),
    pdfOriginalName: z.string().optional().nullable(),
    effectiveDate: z.string().optional().nullable(),
    dueDate: z.string().optional().nullable(),
    expiryDate: z.string().optional().nullable(),
    changeNotes: z.string().optional().nullable(),
    parentPolicyId: z.string().trim().min(1).optional().nullable(),
    assignees: z.union([z.array(z.string()), z.literal('ALL')]).optional(),
  })
  .superRefine((data, ctx) => {
    const resolvedName = (data.name || data.title || '').trim();
    if (!resolvedName) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['name'],
        message: 'Name is required',
      });
    }

    const rawVer = (data.version || data.versionString || '').trim();
    if (!rawVer) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['version'],
        message: 'Version is required (e.g. v1.0, v1.1, v2.0)',
      });
    } else if (!normalizeVersionLabel(rawVer)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['version'],
        message: 'Version must follow semantic format like v1.0, v1.1, or v2.0',
      });
    }

    const resolvedDate = (data.effectiveDate || data.dueDate || '').trim();
    if (!resolvedDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['effectiveDate'],
        message: 'Effective Date is required',
      });
    } else if (isDateInPast(resolvedDate)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['effectiveDate'],
        message: 'Effective Date cannot be in the past',
      });
    }

    const attachmentRef = data.pdfOriginalName || data.pdfUrl;
    if (attachmentRef && !hasAllowedAttachmentExt(attachmentRef)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pdfUrl'],
        message: 'Only PDF (.pdf) and Word (.docx) policy attachments are supported',
      });
    }
  });

export const updatePolicySchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    version: z.string().trim().max(30).optional(),
    versionString: z.string().trim().max(30).optional(),
    content: z.string().trim().min(1).optional(),
    category: z.string().trim().min(1).optional(),
    description: z.string().optional().nullable(),
    status: z.enum(['DRAFT', 'PUBLISHED', 'ARCHIVED']).optional(),
    pdfUrl: z.string().optional().nullable(),
    pdfOriginalName: z.string().optional().nullable(),
    effectiveDate: z.string().optional().nullable(),
    expiryDate: z.string().optional().nullable(),
    changeNotes: z.string().optional().nullable(),
    dueDate: z.string().optional().nullable(),
    incrementVersion: z.boolean().optional(),
    assignees: z.union([z.array(z.string()), z.literal('ALL')]).optional(),
  })
  .superRefine((data, ctx) => {
    const rawVer = (data.version || data.versionString || '').trim();
    if (rawVer && !normalizeVersionLabel(rawVer)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['version'],
        message: 'Version must follow semantic format like v1.0, v1.1, or v2.0',
      });
    }
    const resolvedDate = data.effectiveDate ?? data.dueDate;
    if (resolvedDate && isDateInPast(resolvedDate)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['effectiveDate'],
        message: 'Effective Date cannot be in the past',
      });
    }
    const attachmentRef = data.pdfOriginalName || data.pdfUrl;
    if (attachmentRef && !hasAllowedAttachmentExt(attachmentRef)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pdfUrl'],
        message: 'Only PDF (.pdf) and Word (.docx) policy attachments are supported',
      });
    }
  });

export const signPolicySchema = z.object({
  acknowledged: z.boolean().refine((val) => val === true, {
    message: 'You must acknowledge having read and agreed to the policy',
  }),
});

export const assignPolicySchema = z.object({
  userIds: z.array(z.string()).optional(),
  target: z.enum(['ALL', 'INDIVIDUAL']).optional(),
  dueAt: z
    .string()
    .optional()
    .nullable()
    .refine((val) => !val || !isDateInPast(val), {
      message: 'Effective Date cannot be in the past',
    }),
});

export const reminderSchema = z.object({
  userId: z.string().optional().nullable(),
  customMessage: z.string().optional().nullable(),
});

export const sendPolicyMessagesSchema = z.object({
  recipientMode: z.enum(['EMPLOYEES', 'REPORTING_MANAGERS']),
  recipientIds: z.array(z.string().min(1)).min(1, 'Select at least one recipient'),
  policyId: z.string().optional().nullable(),
  policyIds: z.array(z.string()).optional(),
  assignmentIds: z.array(z.string()).optional(),
  affectedEmployeeIds: z.array(z.string()).optional(),
  messageType: z
    .enum([
      'Compliance Reminder',
      'Sign-Off Reminder',
      'Reporting Manager Escalation',
      'Direct Message',
    ])
    .optional(),
  customMessage: z
    .string({ error: 'Message content is required' })
    .trim()
    .min(1, 'Please enter a message before sending')
    .max(1000, 'Message cannot exceed 1000 characters'),
});

export const publishPolicySchema = z.object({
  assignees: z.union([z.array(z.string()), z.literal('ALL')]).optional(),
});

export const bulkArchivePoliciesSchema = z.object({
  policyIds: z.array(z.string().min(1)).min(1, 'Select at least one policy'),
});

export const policyIdParamSchema = z.object({
  id: z.string().min(1),
});

export const listPoliciesQuerySchema = z.object({
  status: z.string().max(50).optional(),
  category: z.string().max(100).optional(),
  search: z.string().max(200).optional(),
  includeArchived: z.enum(['true', 'false']).optional(),
  sortBy: z.enum(['title', 'version', 'publishedAt', 'effectiveDate', 'status', 'createdAt']).optional(),
  sortOrder: z.enum(['asc', 'desc']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export const versionHistoryQuerySchema = z.object({
  policyId: z.string().max(100).optional(),
  policyName: z.string().max(200).optional(),
  version: z.string().max(50).optional(),
  status: z.string().max(50).optional(),
  search: z.string().max(200).optional(),
  sortBy: z.enum(['policyName', 'version', 'publishedAt', 'archivedAt', 'status']).optional(),
  sortOrder: z.enum(['asc', 'desc']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export const complianceRegistryQuerySchema = z.object({
  policyId: z.string().max(100).optional(),
  employeeId: z.string().max(100).optional(),
  managerId: z.string().max(100).optional(),
  version: z.string().max(50).optional(),
  status: z.enum(['ALL', 'SIGNED', 'PENDING', 'OVERDUE']).optional(),
  search: z.string().max(200).optional(),
  sortBy: z
    .enum(['employeeName', 'reportingManager', 'policyName', 'version', 'publishedDate', 'effectiveDate', 'signedOn', 'status'])
    .optional(),
  sortOrder: z.enum(['asc', 'desc']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export const pendingComplianceQuerySchema = z.object({
  policyId: z.string().max(100).optional(),
  employeeId: z.string().max(100).optional(),
  managerId: z.string().max(100).optional(),
  version: z.string().max(50).optional(),
  search: z.string().max(200).optional(),
});

export const notificationHistoryQuerySchema = z.object({
  messageType: z.string().max(100).optional(),
  policyId: z.string().max(100).optional(),
  days: z.coerce.number().int().min(1).max(3650).optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  search: z.string().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export const policyIdQuerySchema = z.object({
  policyId: z.string().max(100).optional(),
});

export const createPolicyVersionSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    version: z.string().trim().max(30).optional(),
    versionString: z.string().trim().max(30).optional(),
    content: z.string().optional(),
    description: z.string().optional().nullable(),
    changeNotes: z.string().optional().nullable(),
    pdfUrl: z.string().optional().nullable(),
    pdfOriginalName: z.string().optional().nullable(),
    effectiveDate: z.string().optional().nullable(),
    expiryDate: z.string().optional().nullable(),
    dueDate: z.string().optional().nullable(),
    status: z.enum(['DRAFT', 'PUBLISHED']).default('PUBLISHED'),
    assignees: z.union([z.array(z.string()), z.literal('ALL')]).optional(),
  })
  .superRefine((data, ctx) => {
    const rawVer = (data.version || data.versionString || '').trim();
    if (rawVer && !normalizeVersionLabel(rawVer)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['version'],
        message: 'Version must follow semantic format like v1.0, v1.1, or v2.0',
      });
    }
    const resolvedDate = data.effectiveDate ?? data.dueDate;
    if (resolvedDate && isDateInPast(resolvedDate)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['effectiveDate'],
        message: 'Effective Date cannot be in the past',
      });
    }
    if (!data.pdfUrl && (!data.content || !data.content.trim())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['content'],
        message: 'Provide policy content text or attach a PDF/DOCX document',
      });
    }
    const attachmentRef = data.pdfOriginalName || data.pdfUrl;
    if (attachmentRef && !hasAllowedAttachmentExt(attachmentRef)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pdfUrl'],
        message: 'Only PDF (.pdf) and Word (.docx) policy attachments are supported',
      });
    }
  });

export const restorePolicyVersionSchema = z.object({
  changeNotes: z.string().optional().nullable(),
  effectiveDate: z
    .string()
    .optional()
    .nullable()
    .refine((val) => !val || !isDateInPast(val), {
      message: 'Effective Date cannot be in the past',
    }),
  expiryDate: z.string().optional().nullable(),
  dueDate: z
    .string()
    .optional()
    .nullable()
    .refine((val) => !val || !isDateInPast(val), {
      message: 'Effective Date cannot be in the past',
    }),
  assignees: z.union([z.array(z.string()), z.literal('ALL')]).optional(),
});
