import { randomUUID } from 'node:crypto';
import type { Database, FeedbackDocument, UserDocument } from './database';
import { publicDocument } from './database';
import type { Feedback, Project, ReviewerProfile } from '../../shared/schema';
import type { Config } from './config';
import type { Mailer } from './mail';
import type { RealtimeHub } from './realtime';
import { memberProject, projectCommand } from './projects';
import { feedbackCommand } from './feedback';
import { ApiError } from './errors';
interface Mapping {
  _id: string;
  projectId: string;
  feedbackId?: string;
  complete?: boolean;
  createdAt: string;
}
export async function migrateProject(
  db: Database,
  hub: RealtimeHub,
  mail: Mailer,
  config: Config,
  user: UserDocument,
  source: Project,
) {
  const key = `${user.id}:project:${source.id}`;
  const mapping = await db.db
    .collection<Mapping>('local_migrations')
    .findOneAndUpdate(
      { _id: key },
      { $setOnInsert: { projectId: randomUUID(), createdAt: new Date().toISOString() } },
      { upsert: true, returnDocument: 'after' },
    );
  if (!mapping) throw new ApiError(500, 'Could not prepare the shared project.');
  const existing = await db.projects.findOne({ _id: mapping.projectId });
  if (existing) {
    await memberProject(db, existing.id, user, true);
    return publicDocument(existing);
  }
  try {
    await projectCommand(db, hub, mail, config, user, {
      type: 'project.save',
      project: {
        ...source,
        status: 'active',
        id: mapping.projectId,
        members: undefined,
        ownerId: undefined,
        revision: undefined,
      },
    });
  } catch (e) {
    if (!(e instanceof ApiError && e.statusCode === 409)) throw e;
  }
  const project = await db.projects.findOne({ _id: mapping.projectId, ownerId: user.id });
  if (!project) throw new ApiError(409, 'The shared project changed. Retry the copy.');
  return publicDocument(project);
}
export async function migrateFeedback(
  db: Database,
  hub: RealtimeHub,
  user: UserDocument,
  projectId: string,
  source: Feedback,
  sourceProfile: ReviewerProfile,
) {
  const { p, role } = await memberProject(db, projectId, user, true);
  if (role !== 'owner') throw new ApiError(403, 'Only the project owner can copy local history.');
  const projectMap = await db.db
    .collection<Mapping>('local_migrations')
    .findOne({ _id: `${user.id}:project:${source.projectId}`, projectId: p.id });
  if (!projectMap)
    throw new ApiError(422, 'Copy the original local project before copying its feedback.');
  const key = `${user.id}:feedback:${source.id}`;
  const maps = db.db.collection<Mapping>('local_migrations');
  const mapping = await maps.findOneAndUpdate(
    { _id: key },
    {
      $setOnInsert: {
        projectId: p.id,
        feedbackId: randomUUID(),
        createdAt: new Date().toISOString(),
      },
    },
    { upsert: true, returnDocument: 'after' },
  );
  if (!mapping?.feedbackId || mapping.projectId !== p.id)
    throw new ApiError(409, 'This local feedback was already copied into another shared project.');
  let existing = await db.feedback.findOne({ _id: mapping.feedbackId });
  if (existing && mapping.complete) return publicDocument(existing);
  if (!existing) {
    await feedbackCommand(db, hub, user, {
      type: 'feedback.create',
      id: mapping.feedbackId,
      projectId: p.id,
      body: source.body,
      priority: source.priority,
      category: source.category,
      anchor: source.anchor,
      metadata: source.metadata,
      attachments: source.attachments,
      screenshot: source.screenshot,
    });
    existing = await db.feedback.findOne({ _id: mapping.feedbackId });
  }
  if (!existing) throw new ApiError(500, 'Could not copy local feedback.');
  if (existing.revision !== 1)
    throw new ApiError(
      409,
      'The copied thread was updated before import finished. Its shared changes were preserved.',
    );
  const now = new Date().toISOString();
  const provenance = (id: string, authorId: string, createdAt: string) => ({
    source: 'local' as const,
    originalId: id,
    originalAuthorLabel: authorId === sourceProfile.id ? sourceProfile.name : 'Imported reviewer',
    originalCreatedAt: createdAt,
    importedBy: user.id,
    importedAt: now,
  });
  const record: FeedbackDocument = {
    ...existing,
    status: source.status,
    createdAt: source.createdAt,
    updatedAt: now,
    importedFrom: provenance(source.id, source.authorId, source.createdAt),
    replies: source.replies.map((r) => ({
      ...r,
      id: randomUUID(),
      authorId: user.id,
      importedFrom: provenance(r.id, r.authorId, r.createdAt),
    })),
    activity: [
      ...source.activity.slice(-19999).map((a) => ({
        ...a,
        id: randomUUID(),
        authorId: user.id,
        action: `imported: ${a.action}`.slice(0, 100),
      })),
      { id: randomUUID(), authorId: user.id, action: 'imported-local-history', createdAt: now },
    ],
    revision: 2,
  };
  if (Buffer.byteLength(JSON.stringify(record)) > 8 * 1024 * 1024)
    throw new ApiError(422, 'This thread is too large to copy in one operation.');
  const updated = await db.feedback.replaceOne({ _id: existing.id, revision: 1 }, record);
  if (!updated.modifiedCount)
    throw new ApiError(409, 'The shared thread changed. Its changes were preserved.');
  await maps.updateOne({ _id: key }, { $set: { complete: true } });
  await hub.publish(p.id);
  return publicDocument(record);
}
