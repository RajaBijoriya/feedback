import { z } from 'zod';
export const statuses = [
  'open',
  'assigned',
  'in-progress',
  'ready-for-review',
  'resolved',
] as const;
export const priorities = ['low', 'medium', 'high', 'urgent'] as const;
export const categories = [
  'design',
  'content',
  'functionality',
  'responsive',
  'accessibility',
  'bug',
  'general',
] as const;
export type FeedbackStatus = (typeof statuses)[number];
export type FeedbackPriority = (typeof priorities)[number];
export type FeedbackCategory = (typeof categories)[number];
export type StorageSchemaVersion = 1;
const stamp = { createdAt: z.string().datetime(), updatedAt: z.string().datetime() };
const id = z.string().uuid();
export const localProvenanceSchema = z.object({
  source: z.literal('local'),
  originalId: id,
  originalAuthorLabel: z.string().max(80),
  originalCreatedAt: z.string().datetime(),
  importedBy: id,
  importedAt: z.string().datetime(),
});
export const memberSchema = z.object({
  email: z.string().email().toLowerCase(),
  userId: id.optional(),
  name: z.string().max(80).optional(),
  role: z.enum(['owner', 'manager', 'reviewer']),
  status: z.enum(['invited', 'active']),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ProjectMember = z.infer<typeof memberSchema>;
export const projectSchema = z.object({
  id,
  name: z.string().trim().min(1).max(100),
  description: z.string().max(1000),
  domains: z.array(z.string().url()).min(1).max(30),
  environment: z.enum(['staging', 'development', 'production']),
  status: z.enum(['active', 'archived']),
  ownerId: id.optional(),
  websiteOrigin: z.string().url().optional(),
  members: z.array(memberSchema).max(500).optional(),
  revision: z.number().int().nonnegative().optional(),
  ...stamp,
});
export type Project = z.infer<typeof projectSchema>;
export const profileSchema = z.object({
  id,
  name: z.string().trim().min(1).max(80),
  email: z.string().email().optional(),
  ...stamp,
});
export type ReviewerProfile = z.infer<typeof profileSchema>;
const rectSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().nonnegative().finite(),
  height: z.number().nonnegative().finite(),
});
export const anchorSchema = z.object({
  version: z.literal(1),
  url: z.string().url(),
  pageId: z.string(),
  origin: z.string().url(),
  tag: z
    .string()
    .regex(/^[a-z][a-z0-9-]*$/i)
    .max(40),
  stableId: z.string().max(200).optional(),
  attributes: z.record(z.string(), z.string().max(300)),
  selector: z.string().max(2000),
  alternatives: z.array(z.string().max(2000)).max(20),
  domPath: z.string().max(2000),
  text: z.string().max(200),
  label: z.string().max(200),
  role: z.string().max(80),
  reference: z.string().max(2000),
  parentText: z.string().max(200),
  rect: rectSchema,
  relative: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }),
  viewport: z.object({ width: z.number(), height: z.number() }),
  scroll: z.object({ x: z.number(), y: z.number() }),
  layout: z.enum(['mobile', 'desktop']),
  createdAt: z.string().datetime(),
});
export type FeedbackAnchor = z.infer<typeof anchorSchema>;
export const attachmentSchema = z.object({
  id,
  name: z.string().max(200),
  type: z.string().max(100),
  size: z
    .number()
    .min(0)
    .max(10 * 1024 * 1024),
  ...stamp,
});
export type FeedbackAttachment = z.infer<typeof attachmentSchema>;
export const screenshotSchema = z.object({
  id,
  width: z.number().positive(),
  height: z.number().positive(),
  dpr: z.number().positive(),
  viewport: z.object({ width: z.number().positive(), height: z.number().positive() }).optional(),
  zoom: z.number().positive().optional(),
  rect: rectSchema,
  capturedAt: z.string().datetime(),
});
export type FeedbackScreenshot = z.infer<typeof screenshotSchema>;
export const replySchema = z.object({
  id,
  authorId: id,
  body: z.string().trim().min(1).max(5000),
  importedFrom: localProvenanceSchema.optional(),
  ...stamp,
});
export type FeedbackReply = z.infer<typeof replySchema>;
export const activitySchema = z.object({
  id,
  authorId: id,
  action: z.string().max(100),
  from: z.string().max(100).optional(),
  to: z.string().max(100).optional(),
  createdAt: z.string().datetime(),
});
export type FeedbackActivity = z.infer<typeof activitySchema>;
export const metadataSchema = z.object({
  url: z.string().url(),
  title: z.string().max(300),
  browser: z.string().max(400),
  os: z.string().max(100),
  viewport: z.object({ width: z.number(), height: z.number() }),
  dpr: z.number(),
  orientation: z.string().max(80),
  zoom: z.number().optional(),
  createdAt: z.string().datetime(),
});
export type BrowserMetadata = z.infer<typeof metadataSchema>;
export const feedbackSchema = z.object({
  id,
  projectId: id,
  number: z.number().int().positive(),
  authorId: id,
  importedFrom: localProvenanceSchema.optional(),
  body: z.string().trim().min(1).max(5000),
  status: z.enum(statuses),
  priority: z.enum(priorities),
  category: z.enum(categories),
  anchor: anchorSchema,
  metadata: metadataSchema,
  replies: z.array(replySchema).max(10000),
  activity: z.array(activitySchema).max(20000),
  attachments: z.array(attachmentSchema).max(5),
  screenshot: screenshotSchema.optional(),
  assigneeEmail: z.string().email().optional(),
  revision: z.number().int().nonnegative().optional(),
  ...stamp,
});
export type Feedback = z.infer<typeof feedbackSchema>;
export const settingsSchema = z.object({
  theme: z.enum(['system', 'light', 'dark']),
  showPins: z.boolean(),
  selectedProjectId: id.optional(),
});
export type ExtensionSettings = z.infer<typeof settingsSchema>;
export const databaseSchema = z.object({
  version: z.literal(1),
  projects: z.array(projectSchema),
  feedback: z.array(feedbackSchema),
  profile: profileSchema,
  settings: settingsSchema,
  reviewers: z.array(profileSchema).optional(),
});
export type Database = z.infer<typeof databaseSchema>;
export interface ReviewContext {
  tabId: number;
  url: string;
  title: string;
  enabled: boolean;
  projectId?: string;
  mode: 'browse' | 'comment';
  persistent: boolean;
}
