import { z } from 'zod';

// Zod 4: the v3 `required_error` option is ignored, so custom messages use
// `{ error: '...' }` — see validations/message.schema.js for the same note.

export const CXO_CATEGORIES = ['APPRECIATION', 'SUGGESTION', 'CONCERN', 'QUESTION'];
export const CXO_STATUSES = ['PENDING', 'ACKNOWLEDGED', 'REPLIED', 'CLOSED'];
export const CXO_FILTER_STATUSES = [...CXO_STATUSES, 'AWAITING_REVIEW'];
export const CXO_SORT_OPTIONS = ['newest', 'oldest', 'updated', 'status'];

const id = (label) =>
  z.string({ error: `${label} is required` }).trim().min(1, `${label} cannot be empty`).max(120, `${label} is too long`);

export const cxoAttachmentSchema = z.object({
  id: z.string().trim().min(1).max(120),
  fileName: z.string().trim().min(1).max(255),
  originalName: z.string().trim().min(1).max(255),
  fileUrl: z.string().trim().min(1).max(500),
  mimeType: z.string().trim().max(160).optional().nullable(),
  size: z.coerce.number().int().min(0).max(10 * 1024 * 1024).optional().default(0),
});

export const createCxoMessageSchema = z.object({
  subject: z
    .string({ error: 'Topic / Subject is required' })
    .trim()
    .min(3, 'Topic / Subject must be at least 3 characters')
    .max(150, 'Topic / Subject cannot exceed 150 characters'),
  body: z
    .string({ error: 'Message / Details is required' })
    .trim()
    .min(10, 'Message / Details must be at least 10 characters')
    .max(1000, 'Message / Details cannot exceed 1,000 characters'),
  category: z.enum(CXO_CATEGORIES, { error: `Category must be one of: ${CXO_CATEGORIES.join(', ')}` }).default('SUGGESTION'),
  isAnonymous: z.coerce.boolean().default(false),
  targetLeaderId: id('targetLeaderId').nullish(),
  attachments: z.array(cxoAttachmentSchema).max(5, 'You can attach up to 5 files').optional().default([]),
});

export const listCxoQuerySchema = z.object({
  status: z.enum(CXO_FILTER_STATUSES).optional(),
  category: z.enum(CXO_CATEGORIES).optional(),
  // Lets a leader look at their OWN raised messages instead of the inbox.
  scope: z.enum(['mine', 'leadership']).optional(),
  q: z.string().trim().max(150).optional(),
  sort: z.enum(CXO_SORT_OPTIONS).optional().default('newest'),
  overdueOnly: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
  offset: z.coerce.number().int().min(0).optional().default(0),
});

export const cxoIdParamSchema = z.object({ id: id('Message ID') });

export const cxoAttachmentParamSchema = z.object({
  id: id('Message ID'),
  attachmentId: id('Attachment ID'),
});

export const addCxoReplySchema = z.object({
  body: z
    .string({ error: 'Reply is required' })
    .trim()
    .min(1, 'Reply cannot be empty')
    .max(5000, 'Reply cannot exceed 5000 characters'),
  clientId: z.string().trim().min(1).max(100).optional(),
});

export const cxoSocketMessageSchema = z.object({
  submissionId: id('Submission ID'),
  body: z
    .string({ error: 'Reply is required' })
    .trim()
    .min(1, 'Reply cannot be empty')
    .max(5000, 'Reply cannot exceed 5000 characters'),
  clientId: z.string().trim().min(1).max(100).optional(),
});

export const cxoTypingSchema = z.object({
  submissionId: id('Submission ID'),
});

export const cxoReceiptSchema = z.object({
  submissionId: id('Submission ID'),
  replyIds: z.array(id('Reply ID')).max(200).optional(),
});

export const cxoPresenceSyncSchema = z.object({
  userIds: z.array(id('User ID')).max(100).optional(),
});

export const updateCxoMessageSchema = z
  .object({
    status: z.enum(CXO_STATUSES).optional(),
    assignedToId: id('assignedToId').optional(),
  })
  .refine((d) => d.status || d.assignedToId, {
    message: 'Provide a status or an assignee',
  });

export const grantCapabilitySchema = z.object({
  userId: id('userId'),
  capability: z.enum(['LEADERSHIP'], { error: 'Unknown capability' }).default('LEADERSHIP'),
  title: z.string().trim().max(100, 'Title cannot exceed 100 characters').nullish(),
});

export const revokeCapabilitySchema = z.object({
  userId: id('userId'),
  capability: z.enum(['LEADERSHIP'], { error: 'Unknown capability' }).default('LEADERSHIP'),
});
