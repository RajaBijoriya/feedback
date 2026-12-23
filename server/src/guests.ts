import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { tokenHash } from './auth';
import { ApiError } from './errors';
import { memberProject } from './projects';
import type { Database, UserDocument } from './database';
import type { RealtimeHub } from './realtime';
import type { Config } from './config';

type Invite = { _id: string; digest: string; issuer: string; expiresAt: Date };
export function guestAccess(db: Database, hub: RealtimeHub, config: Config) {
  const codes = db.db.collection<Invite>('guest_codes');
  async function manage(user: UserDocument, body: unknown) {
    const { projectId, revoke } = z
      .object({ projectId: z.string().uuid(), revoke: z.boolean() })
      .parse(body);
    const { p } = await memberProject(db, projectId, user, true);
    if (revoke) {
      await codes.deleteOne({ _id: p.id });
      return { ok: true };
    }
    if (p.status !== 'active' || p.members.length >= 500)
      throw new ApiError(409, 'Project is archived or full.');
    const code = randomBytes(16).toString('hex');
    const expiresAt = new Date(Date.now() + 86400000);
    await codes.replaceOne(
      { _id: p.id },
      { digest: tokenHash(code), issuer: user.id, expiresAt },
      { upsert: true },
    );
    return { code, expiresAt: expiresAt.toISOString() };
  }
  async function join(body: unknown) {
    const { code, name } = z
      .object({
        code: z
          .string()
          .trim()
          .toLowerCase()
          .regex(/^[a-f0-9]{32}$/),
        name: z.string().trim().min(1).max(72),
      })
      .parse(body);
    const now = new Date(),
      stamp = now.toISOString();
    const invite = await codes.findOneAndDelete({
      digest: tokenHash(code),
      expiresAt: { $gt: now },
    });
    if (!invite)
      throw new ApiError(403, 'This code is invalid, expired or already used. Ask for a new code.');
    const id = randomUUID(),
      email = id + '@guest.invalid',
      display = name + ' (guest)';
    const user = {
      _id: id,
      id,
      email,
      name: display,
      createdAt: stamp,
      updatedAt: stamp,
    };
    const token = randomBytes(32).toString('base64url'),
      expiresAt = new Date(now.getTime() + config.sessionDays * 86400000);
    await db.users.insertOne(user);
    try {
      await db.sessions.insertOne({
        _id: tokenHash(token),
        userId: id,
        createdAt: now,
        expiresAt,
      });
      const result = await db.projects.updateOne(
        {
          _id: invite._id,
          status: 'active',
          'members.499': { $exists: false },
          members: {
            $elemMatch: {
              userId: invite.issuer,
              status: 'active',
              role: { $in: ['owner', 'manager'] },
            },
          },
        },
        {
          $push: {
            members: {
              userId: id,
              email,
              name: display,
              role: 'reviewer',
              status: 'active',
              createdAt: stamp,
              updatedAt: stamp,
            },
          },
          $inc: { revision: 1 },
          $set: { updatedAt: stamp },
        },
      );
      if (!result.modifiedCount)
        throw new ApiError(403, 'Project unavailable or invitation no longer authorized.');
    } catch (e) {
      await db.sessions.deleteOne({ _id: tokenHash(token) });
      await db.users.deleteOne({ _id: id });
      throw e;
    }
    await hub.publish(invite._id);
    return {
      token,
      expiresAt: expiresAt.toISOString(),
      user: { id, email, name: display, createdAt: stamp, updatedAt: stamp },
    };
  }
  // A private device key is independent of the one-time codes given to reviewers.
  async function owner(body: unknown) {
    const { key, name, create } = z
      .object({
        key: z.string().regex(/^[a-f0-9]{64}$/),
        name: z.string().trim().min(1).max(80),
        create: z.boolean(),
      })
      .parse(body);
    const email = tokenHash('owner:' + key).slice(0, 48) + '@owner.invalid';
    const now = new Date(),
      stamp = now.toISOString(),
      id = randomUUID();
    const user = await db.users.findOneAndUpdate(
      { email },
      {
        $setOnInsert: {
          _id: id,
          id,
          email,
          name,
          createdAt: stamp,
          updatedAt: stamp,
        },
      },
      { upsert: create, returnDocument: 'after' },
    );
    if (!user) throw new ApiError(403, 'Owner key not recognized on this workspace.');
    const token = randomBytes(32).toString('base64url'),
      expiresAt = new Date(now.getTime() + config.sessionDays * 86400000);
    await db.sessions.insertOne({
      _id: tokenHash(token),
      userId: user.id,
      createdAt: now,
      expiresAt,
    });
    return {
      token,
      expiresAt: expiresAt.toISOString(),
      user: {
        id: user.id,
        name: user.name,
        email,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      },
    };
  }
  return { manage, join, owner };
}
