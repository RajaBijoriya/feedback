import { randomUUID } from 'node:crypto';
import type { Database, FeedbackDocument, UserDocument } from './database';
import { publicDocument } from './database';
import type { CloudCommand } from '../../shared/cloud';
import type { FeedbackAttachment } from '../../shared/schema';
import type { RealtimeHub } from './realtime';
import { memberProject } from './projects';
import { ApiError } from './errors';
import { safeUrl, pageId, origin } from '../../shared/url';
const assetIds = (f: Pick<FeedbackDocument, 'attachments' | 'screenshot'>) => [
  ...f.attachments.map((a) => a.id),
  ...(f.screenshot ? [f.screenshot.id] : []),
];
async function checkAssets(
  db: Database,
  projectId: string,
  user: UserDocument,
  feedbackId: string,
  attachments: FeedbackAttachment[],
  screenshot?: { id: string },
) {
  const ids = [...attachments.map((a) => a.id), ...(screenshot ? [screenshot.id] : [])];
  if (new Set(ids).size !== ids.length)
    throw new ApiError(422, 'An attachment was listed more than once.');
  for (const id of ids) {
    const file = await db.bucket
      .find({
        'metadata.publicId': id,
        'metadata.projectId': projectId,
        'metadata.ownerId': user.id,
      })
      .next();
    if (!file || (file.metadata?.feedbackId && file.metadata.feedbackId !== feedbackId))
      throw new ApiError(422, 'An attachment is missing or belongs to a different feedback.');
    const a = attachments.find((a) => a.id === id);
    if (a && (a.size !== file.length || a.type !== file.metadata?.type))
      throw new ApiError(422, 'Attachment metadata does not match the uploaded file.');
    if (screenshot?.id === id && file.metadata?.type !== 'image/png')
      throw new ApiError(422, 'Screenshots must be PNG images.');
  }
}
export async function feedbackCommand(
  db: Database,
  hub: RealtimeHub,
  user: UserDocument,
  m: CloudCommand,
) {
  const now = new Date().toISOString();
  if (m.type === 'feedback.create') {
    const { p } = await memberProject(db, m.projectId, user);
    if (p.status !== 'active') throw new ApiError(403, 'This project is archived.');
    const existing = await db.feedback.findOne({ _id: m.id });
    if (existing) {
      if (existing.projectId !== p.id || existing.authorId !== user.id)
        throw new ApiError(409, 'Feedback ID is already in use.');
      return publicDocument(existing);
    }
    const a = m.anchor;
    if (
      !p.domains.includes(origin(a.url)) ||
      origin(a.url) !== a.origin ||
      pageId(a.url) !== a.pageId ||
      pageId(m.metadata.url) !== a.pageId
    )
      throw new ApiError(422, 'Feedback must belong to an authorized project page.');
    await checkAssets(db, p.id, user, m.id, m.attachments, m.screenshot);
    const counter = await db.projects.findOneAndUpdate(
      {
        _id: p.id,
        members: { $elemMatch: { userId: user.id, status: 'active' } },
        status: 'active',
      },
      { $inc: { feedbackCounter: 1 } },
      { returnDocument: 'after' },
    );
    if (!counter) throw new ApiError(403, 'Your project access changed.');
    const f: FeedbackDocument = {
      _id: m.id,
      id: m.id,
      projectId: p.id,
      number: counter.feedbackCounter!,
      authorId: user.id,
      body: m.body,
      status: 'open',
      category: m.category,
      priority: m.priority,
      anchor: { ...a, url: p.websiteOrigin ? a.pageId : safeUrl(a.url) },
      metadata: { ...m.metadata, url: p.websiteOrigin ? a.pageId : safeUrl(m.metadata.url) },
      attachments: m.attachments,
      screenshot: m.screenshot,
      replies: [],
      activity: [{ id: randomUUID(), authorId: user.id, action: 'created', createdAt: now }],
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await db.feedback.insertOne(f);
    } catch (e) {
      if ((e as { code?: number }).code !== 11000) throw e;
      const saved = await db.feedback.findOne({ _id: m.id, projectId: p.id, authorId: user.id });
      if (saved) return publicDocument(saved);
      throw new ApiError(409, 'Feedback was changed. Refresh and try again.');
    }
    await db.db
      .collection('assets.files')
      .updateMany(
        { 'metadata.publicId': { $in: assetIds(f) } },
        { $set: { 'metadata.feedbackId': f.id } },
      );
    await hub.publish(p.id);
    return publicDocument(f);
  }
  if (!('id' in m)) throw new ApiError(400, 'Invalid feedback operation.');
  const f = await db.feedback.findOne({ _id: m.id });
  if (!f) throw new ApiError(404, 'Feedback not found.');
  const { p, role } = await memberProject(db, f.projectId, user);
  if (p.status !== 'active')
    throw new ApiError(403, 'Restore the project before changing feedback.');
  if (!('expectedRevision' in m) || m.expectedRevision !== f.revision)
    throw new ApiError(409, 'This conversation changed. Refresh and try again.');
  if (m.type === 'feedback.delete' || m.type === 'feedback.edit') {
    if (
      f.authorId !== user.id &&
      !(m.type === 'feedback.delete' && ['owner', 'manager'].includes(role))
    )
      throw new ApiError(403, 'Only the author can edit or delete this comment.');
    if (m.type === 'feedback.delete') {
      const result = await db.feedback.deleteOne({ _id: f.id, revision: f.revision });
      if (!result.deletedCount) throw new ApiError(409, 'This conversation changed.');
      const files = await db.bucket.find({ 'metadata.feedbackId': f.id }).toArray();
      for (const file of files) await db.bucket.delete(file._id);
      await hub.publish(p.id);
      return;
    }
    f.body = m.body;
    f.activity.push({ id: randomUUID(), authorId: user.id, action: 'edited', createdAt: now });
  }
  if (m.type === 'feedback.status' && f.status !== m.status) {
    f.activity.push({
      id: randomUUID(),
      authorId: user.id,
      action: 'status',
      from: f.status,
      to: m.status,
      createdAt: now,
    });
    f.status = m.status;
  }
  if (m.type === 'feedback.priority') f.priority = m.priority;
  if (m.type === 'feedback.assign') {
    if (!['owner', 'manager'].includes(role))
      throw new ApiError(403, 'Only owners and managers can assign feedback.');
    if (m.email && !p.members.some((member) => member.email === m.email?.toLowerCase()))
      throw new ApiError(422, 'Assign feedback to a project member.');
    const previous = f.assigneeEmail;
    f.assigneeEmail = m.email?.toLowerCase() || undefined;
    if (f.assigneeEmail && f.status === 'open') {
      f.activity.push({
        id: randomUUID(),
        authorId: user.id,
        action: 'status',
        from: 'open',
        to: 'assigned',
        createdAt: now,
      });
      f.status = 'assigned';
    }
    f.activity.push({
      id: randomUUID(),
      authorId: user.id,
      action: 'assigned',
      from: previous,
      to: f.assigneeEmail,
      createdAt: now,
    });
  }
  if (m.type === 'feedback.reply') {
    if (!f.replies.some((r) => r.id === m.replyId)) {
      if (f.replies.length >= 10000)
        throw new ApiError(422, 'This thread reached its reply limit.');
      f.replies.push({
        id: m.replyId,
        authorId: user.id,
        body: m.body,
        createdAt: now,
        updatedAt: now,
      });
    }
  }
  if (m.type === 'reply.edit' || m.type === 'reply.delete') {
    const reply = f.replies.find((r) => r.id === m.replyId);
    if (!reply) throw new ApiError(404, 'Reply not found.');
    if (reply.authorId !== user.id) throw new ApiError(403, 'Only the reply author can change it.');
    if (m.type === 'reply.edit') {
      reply.body = m.body;
      reply.updatedAt = now;
    } else f.replies = f.replies.filter((r) => r.id !== m.replyId);
  }
  if (m.type === 'feedback.reanchor') {
    if (p.websiteOrigin && f.authorId !== user.id)
      throw new ApiError(403, 'Only the author can move a public pin.');
    if (
      origin(m.anchor.url) !== f.anchor.origin ||
      pageId(m.anchor.url) !== f.anchor.pageId ||
      m.anchor.origin !== f.anchor.origin ||
      m.anchor.pageId !== f.anchor.pageId
    )
      throw new ApiError(422, 'Reattach feedback on the original project page.');
    f.anchor = { ...m.anchor, url: p.websiteOrigin ? m.anchor.pageId : safeUrl(m.anchor.url) };
    f.activity.push({ id: randomUUID(), authorId: user.id, action: 'reattached', createdAt: now });
  }
  f.updatedAt = now;
  if (f.activity.length > 20000 || Buffer.byteLength(JSON.stringify(f)) > 8 * 1024 * 1024)
    throw new ApiError(
      422,
      'This conversation reached its size limit. Export it and start a new feedback thread.',
    );
  const revision = f.revision;
  f.revision++;
  const result = await db.feedback.replaceOne({ _id: f.id, revision }, f);
  if (!result.modifiedCount)
    throw new ApiError(409, 'This conversation changed. Refresh and try again.');
  await hub.publish(p.id);
  return publicDocument(f);
}
