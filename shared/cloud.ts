import { z } from 'zod';
import {
  anchorSchema,
  attachmentSchema,
  categories,
  metadataSchema,
  priorities,
  projectSchema,
  screenshotSchema,
  statuses,
} from './schema';
const id = z.string().uuid(),
  body = z.string().trim().min(1).max(5000);
export const cloudCommandSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('project.save'),
    project: projectSchema,
    expectedRevision: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('project.delete'),
    id,
    expectedRevision: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('member.invite'),
    projectId: id,
    email: z.string().email().max(254),
    role: z.enum(['manager', 'reviewer']),
  }),
  z.object({ type: z.literal('member.remove'), projectId: id, email: z.string().email().max(254) }),
  z.object({
    type: z.literal('member.role'),
    projectId: id,
    email: z.string().email().max(254),
    role: z.enum(['manager', 'reviewer']),
  }),
  z.object({ type: z.literal('profile'), name: z.string().trim().min(1).max(80) }),
  z.object({
    type: z.literal('feedback.create'),
    id,
    projectId: id,
    body,
    category: z.enum(categories),
    priority: z.enum(priorities),
    anchor: anchorSchema,
    metadata: metadataSchema,
    attachments: z.array(attachmentSchema).max(5),
    screenshot: screenshotSchema.optional(),
  }),
  z.object({
    type: z.literal('feedback.edit'),
    id,
    body,
    expectedRevision: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('feedback.delete'),
    id,
    expectedRevision: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('feedback.status'),
    id,
    status: z.enum(statuses),
    expectedRevision: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('feedback.priority'),
    id,
    priority: z.enum(priorities),
    expectedRevision: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('feedback.assign'),
    id,
    email: z.string().email().nullable(),
    expectedRevision: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('feedback.reply'),
    id,
    replyId: id,
    body,
    expectedRevision: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('reply.edit'),
    id,
    replyId: id,
    body,
    expectedRevision: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('reply.delete'),
    id,
    replyId: id,
    expectedRevision: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('feedback.reanchor'),
    id,
    anchor: anchorSchema,
    expectedRevision: z.number().int().nonnegative(),
  }),
]);
export type CloudCommand = z.infer<typeof cloudCommandSchema>;
export const cloudSessionSchema = z.object({
  apiUrl: z.string().url(),
  token: z.string().min(32),
  userId: id,
  expiresAt: z.string().datetime(),
});
export type CloudSession = z.infer<typeof cloudSessionSchema>;
export interface CloudStatus {
  mode: 'local' | 'shared';
  apiUrl?: string;
  email?: string;
  connected: boolean;
  syncMode?: 'poll' | 'websocket';
  error?: string;
}
export const signInSchema = z.object({ email: z.string().email().max(254) });
export const verifySchema = z.object({
  email: z.string().email().max(254),
  code: z.string().regex(/^\d{6}$/),
  name: z.string().trim().min(1).max(80),
});
