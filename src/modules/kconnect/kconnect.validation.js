import { z } from 'zod';
import { kconnectConfig } from './config.js';

const id = z.string().trim().min(1).max(64);
const refType = z.enum(['goal', 'task', 'person', 'policy']);
const tzOffset = z.coerce.number().int().min(-840).max(840).default(0);

export const askSchema = z.object({
  text: z.string().trim().min(1, 'Ask a question').max(kconnectConfig.maxQuestionLength),
  refs: z.array(z.object({ type: refType, id, label: z.string().max(200).optional() })).max(4).default([]),
  context: z.object({ type: refType, id }).nullish(),
  tzOffset,
  source: z.enum(['typed', 'chip', 'welcome']).default('typed'),
  replyTo: z.string().trim().max(64).nullish(),
});

export const feedbackSchema = z.object({
  answerId: z.string().uuid(),
  helpful: z.boolean(),
});

export const suggestSchema = z.object({
  type: z.enum(['work', 'person', 'policy']).default('work'),
  q: z.string().trim().max(80).default(''),
});

export const summarySchema = z.object({ tzOffset });
