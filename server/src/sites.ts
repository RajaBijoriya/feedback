import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database, UserDocument } from './database';
import { ApiError } from './errors';
import { origin } from '../../shared/url';

// Public reviews never reuse a private project's domain list or grant management roles.
export async function joinWebsite(db: Database, user: UserDocument, body: unknown) {
  const input = z.object({ origin: z.string().url().max(2048) }).parse(body);
  const url = new URL(input.origin);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new ApiError(422, 'Enter one HTTP or HTTPS website origin.');
  const websiteOrigin = origin(input.origin);
  const stamp = new Date().toISOString(),
    id = randomUUID();
  try {
    await db.projects.updateOne(
      { websiteOrigin },
      {
        $setOnInsert: {
          _id: id,
          id,
          websiteOrigin,
          ownerId: randomUUID(),
          name: url.host.slice(0, 100),
          description: 'Public website feedback',
          domains: [websiteOrigin],
          environment: 'production',
          status: 'active',
          revision: 1,
          members: [],
          createdAt: stamp,
          updatedAt: stamp,
        },
      },
      { upsert: true },
    );
  } catch (e) {
    if ((e as { code?: number }).code !== 11000) throw e;
  }
  const member = {
    userId: user.id,
    email: user.email,
    name: user.name,
    role: 'reviewer' as const,
    status: 'active' as const,
    createdAt: stamp,
    updatedAt: stamp,
  };
  await db.projects.updateOne(
    { websiteOrigin, status: 'active', 'members.userId': { $ne: user.id } },
    { $push: { members: member }, $inc: { revision: 1 }, $set: { updatedAt: stamp } },
  );
  const p = await db.projects.findOne(
    { websiteOrigin, status: 'active', 'members.userId': user.id },
    { projection: { id: 1 } },
  );
  if (!p) throw new ApiError(403, 'This website review is unavailable.');
  return { projectId: p.id };
}
