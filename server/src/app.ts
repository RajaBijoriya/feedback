import { guestAccess } from './guests';
import { joinWebsite } from './sites';
import { accountSession } from './accounts';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import { MongoClient } from 'mongodb';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { cloudCommandSchema, signInSchema, verifySchema } from '../../shared/cloud';
import { databaseSchema, feedbackSchema, projectSchema, profileSchema } from '../../shared/schema';
import { migrateProject, migrateFeedback } from './migration';
import {
  Database,
  publicDocument,
  type UserDocument,
  type ProjectDocument,
  type FeedbackDocument,
} from './database';
import type { Config } from './config';
import { AuthService } from './auth';
import { smtpMailer, type Mailer } from './mail';
import { RealtimeHub } from './realtime';
import { projectCommand, memberProject } from './projects';
import { feedbackCommand } from './feedback';
import { ApiError } from './errors';
import { validateFile } from '../../shared/validation';
import { functionRateLimit } from './function-rate-limit';

export async function createApp(
  config: Config,
  options: { mailer?: Mailer; client?: MongoClient; logger?: boolean } = {},
) {
  const app = Fastify({
    bodyLimit: 512 * 1024,
    logger: options.logger
      ? {
          redact: [
            'req.headers.authorization',
            'req.body.code',
            'req.body.token',
            'req.body.password',
            'req.body.key',
          ],
        }
      : false,
    trustProxy: config.proxyHops ? (_address, hop) => hop < config.proxyHops : false,
  });
  const client =
    options.client ||
    new MongoClient(config.mongoUri, {
      serverSelectionTimeoutMS: 10000,
      ignoreUndefined: true,
      maxPoolSize: config.serverless ? 5 : 20,
      minPoolSize: 0,
      maxIdleTimeMS: 60000,
    });
  await client.connect();
  const db = new Database(client, config.database);
  await db.initialize();
  if (config.serverless) await functionRateLimit(app, db);
  const mail = options.mailer || smtpMailer(config),
    auth = new AuthService(db, config, mail),
    hub = new RealtimeHub(db);
  await app.register(cors, {
    origin: (value, cb) => {
      if (!value) return cb(null, true);
      const match = /^chrome-extension:\/\/([a-p]{32})$/.exec(value);
      cb(
        null,
        !!match && (config.nodeEnv !== 'production' || config.extensionIds.includes(match[1])),
      );
    },
    methods: ['GET', 'POST', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    credentials: false,
    maxAge: 600,
  });
  await app.register(rateLimit, { max: 180, timeWindow: '1 minute' });
  if (!config.serverless) await app.register(websocket, { options: { maxPayload: 2048 } });
  const assetLimit = (config.serverless ? 4 : 10) * 1024 * 1024;
  app.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: assetLimit },
    (_req, body, done) => done(null, body),
  );
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof z.ZodError)
      return reply.code(422).send({
        message: 'Some fields are invalid. Check the entered values and try again.',
      });
    if (error instanceof ApiError)
      return reply.code(error.statusCode).send({ message: error.message });
    const code = (error as { statusCode?: number }).statusCode;
    if (code && code >= 400 && code < 500)
      return reply.code(code).send({
        message:
          code === 429
            ? 'Too many attempts. Wait a minute before trying again.'
            : code === 413
              ? `This request is too large. Use files up to ${config.serverless ? 4 : 10} MB.`
              : 'The request could not be processed.',
      });
    app.log.error({ err: error }, 'Request failed');
    return reply.code(500).send({
      message: 'FeedbackHub could not complete the request. Try again later.',
    });
  });
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'no-store');
    return payload;
  });
  const authenticated = async (headers: { authorization?: string }) => {
    const value = headers.authorization;
    if (!value?.startsWith('Bearer ')) throw new ApiError(401, 'Sign in to continue.');
    return auth.authenticate(value.slice(7));
  };
  app.get('/health', async () => ({
    ok: true,
    service: 'feedbackhub',
    version: '0.2.0',
    syncMode: config.serverless ? 'poll' : 'websocket',
    maxAssetBytes: assetLimit,
  }));
  // A database-derived version works across independent function instances. No event bus required.
  app.get('/v1/sync', async (req) => {
    const { user } = await authenticated(req.headers);
    const projects = await db.projects
      .find(
        { members: { $elemMatch: { userId: user.id, status: 'active' } } },
        { projection: { _id: 1, revision: 1, members: 1 } },
      )
      .sort({ _id: 1 })
      .limit(1001)
      .toArray();
    if (projects.length > 1000) throw new ApiError(413, 'This account exceeds the project limit.');
    const feedback = await db.feedback
      .find(
        { projectId: { $in: projects.map((p) => p._id) } },
        {
          projection: {
            _id: 1,
            revision: 1,
            authorId: 1,
            'replies.authorId': 1,
          },
        },
      )
      .sort({ _id: 1 })
      .limit(5001)
      .toArray();
    if (feedback.length > 5000) throw new ApiError(413, 'This workspace exceeds the thread limit.');
    const ids = new Set([
      user.id,
      ...projects.flatMap((p) => p.members.flatMap((m) => (m.userId ? [m.userId] : []))),
      ...feedback.flatMap((f) => [f.authorId, ...(f.replies || []).map((r) => r.authorId)]),
    ]);
    const reviewers = await db.users
      .find({ _id: { $in: [...ids] } }, { projection: { _id: 1, updatedAt: 1, name: 1 } })
      .sort({ _id: 1 })
      .toArray();
    return {
      version: createHash('sha256')
        .update(JSON.stringify([projects, feedback, reviewers]))
        .digest('hex'),
      intervalMs: config.syncPollMs,
    };
  });
  app.get('/ready', { config: { rateLimit: false } }, async () => {
    await db.db.command({ ping: 1 });
    return { ok: true };
  });
  app.post(
    '/v1/auth/account',
    { bodyLimit: 4096, config: { rateLimit: { max: 15, timeWindow: '15 minutes' } } },
    async (req) => accountSession(db, config.sessionDays, req.body),
  );
  app.post(
    '/v1/auth/code',
    { config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } },
    async (req) => {
      const { email } = signInSchema.parse(req.body);
      await auth.requestCode(email);
      return {
        message: 'If delivery is available, a sign-in code has been sent. Check your email.',
      };
    },
  );
  app.post(
    '/v1/auth/verify',
    { config: { rateLimit: { max: 20, timeWindow: '15 minutes' } } },
    async (req) => {
      const input = verifySchema.parse(req.body),
        result = await auth.verify(input.email, input.code, input.name);
      const projects = await db.projects
        .find({
          members: { $elemMatch: { userId: result.user.id, status: 'active' } },
        })
        .project<{ id: string }>({ id: 1 })
        .toArray();
      for (const p of projects) await hub.publish(p.id);
      return {
        token: result.token,
        expiresAt: result.expiresAt,
        user: publicDocument(result.user),
      };
    },
  );
  const guests = guestAccess(db, hub, config);
  app.post(
    '/v1/reviewer-owner',
    { config: { rateLimit: { max: 8, timeWindow: '15 minutes' } } },
    async (req) => guests.owner(req.body),
  );
  app.post('/v1/guest-codes', async (req) =>
    guests.manage((await authenticated(req.headers)).user, req.body),
  );
  app.post(
    '/v1/guest-join',
    { config: { rateLimit: { max: 12, timeWindow: '1 minute' } } },
    async (req) => guests.join(req.body),
  );
  app.post('/v1/auth/logout', async (req) => {
    const { session } = await authenticated(req.headers);
    await db.sessions.deleteOne({ _id: session._id });
    hub.revoke(session._id);
    return { ok: true };
  });
  app.post(
    '/v1/websites/join',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (req) => joinWebsite(db, (await authenticated(req.headers)).user, req.body),
  );
  app.get('/v1/snapshot', async (req) => {
    const { user } = await authenticated(req.headers);
    let size = 0;
    const budget = (document: unknown) => {
      size += Buffer.byteLength(JSON.stringify(document));
      if (size > (config.serverless ? 3 : 20) * 1024 * 1024)
        throw new ApiError(
          413,
          'This workspace exceeds the shared snapshot size limit. Ask the administrator to export older projects.',
        );
    };
    const projects: ProjectDocument[] = [];
    for await (const p of db.projects
      .find({ members: { $elemMatch: { userId: user.id, status: 'active' } } })
      .limit(1001)) {
      if (p.websiteOrigin) p.members = p.members.filter((member) => member.userId === user.id);
      budget(p);
      projects.push(p);
    }
    if (projects.length > 1000)
      throw new ApiError(413, 'This account exceeds the project limit for this release.');
    const feedback: FeedbackDocument[] = [];
    for await (const f of db.feedback
      .find({ projectId: { $in: projects.map((p) => p.id) } })
      .limit(5001)) {
      budget(f);
      feedback.push(f);
    }
    if (feedback.length > 5000)
      throw new ApiError(
        413,
        'This workspace exceeds 5,000 threads. Contact the administrator to export older review projects.',
      );
    const userIds = new Set([
      user.id,
      ...projects.flatMap((p) => p.members.flatMap((m) => (m.userId ? [m.userId] : []))),
      ...feedback.flatMap((f) => [f.authorId, ...f.replies.map((r) => r.authorId)]),
    ]);
    const privateMembers = new Set([
      user.id,
      ...projects.filter((p) => !p.websiteOrigin).flatMap((p) => p.members.map((m) => m.userId)),
    ]);
    const reviewers: UserDocument[] = [];
    for await (const person of db.users.find({ _id: { $in: [...userIds] } })) {
      if (!privateMembers.has(person.id)) person.email = person.id + '@member.invalid';
      budget(person);
      reviewers.push(person);
    }
    if (user.email.endsWith('@guest.invalid')) {
      for (const p of projects)
        p.members = p.members
          .filter((m) => m.status === 'active')
          .map((m) => ({
            ...m,
            email: m.userId === user.id ? user.email : m.userId + '@member.invalid',
          }));
      for (const person of reviewers)
        if (person.id !== user.id) person.email = person.id + '@member.invalid';
    }
    return databaseSchema.parse({
      version: 1,
      profile: publicDocument(user),
      projects: projects.map(publicDocument),
      feedback: feedback.map(publicDocument),
      reviewers: reviewers.map(publicDocument),
      settings: { theme: 'system', showPins: true },
    });
  });
  app.post('/v1/commands', async (req) => {
    const { user } = await authenticated(req.headers),
      m = cloudCommandSchema.parse(req.body);
    if (
      user.email.endsWith('@guest.invalid') &&
      !m.type.startsWith('feedback.') &&
      !m.type.startsWith('reply.')
    )
      throw new ApiError(403, 'Guest access is limited to reviewing feedback.');
    const data =
      m.type.startsWith('feedback.') || m.type.startsWith('reply.')
        ? await feedbackCommand(db, hub, user, m)
        : await projectCommand(db, hub, mail, config, user, m);
    return { data: data ?? null };
  });
  app.post('/v1/migrations/project', async (req) => {
    const { user } = await authenticated(req.headers);
    if (user.email.endsWith('@guest.invalid'))
      throw new ApiError(403, 'Only signed-in accounts can import projects.');
    const input = z.object({ project: projectSchema }).parse(req.body);
    return migrateProject(db, hub, mail, config, user, input.project);
  });
  app.post(
    '/v1/migrations/feedback',
    { bodyLimit: (config.serverless ? 4 : 8) * 1024 * 1024 },
    async (req) => {
      const { user } = await authenticated(req.headers);
      const input = z
        .object({
          projectId: z.string().uuid(),
          feedback: feedbackSchema,
          sourceProfile: profileSchema,
        })
        .parse(req.body);
      if (user.email.endsWith('@guest.invalid'))
        throw new ApiError(403, 'Only signed-in accounts can import feedback.');
      return migrateFeedback(db, hub, user, input.projectId, input.feedback, input.sourceProfile);
    },
  );
  const assetQuery = z.object({
    id: z.string().uuid(),
    name: z.string().min(1).max(200),
    type: z.string().max(100),
  });
  app.post<{ Params: { projectId: string } }>(
    '/v1/projects/:projectId/assets',
    { bodyLimit: assetLimit },
    async (req) => {
      const { user } = await authenticated(req.headers);
      const { p } = await memberProject(db, z.string().uuid().parse(req.params.projectId), user);
      if (p.status !== 'active') throw new ApiError(403, 'This project is archived.');
      const input = assetQuery.parse(req.query);
      const bytes = req.body;
      if (!Buffer.isBuffer(bytes)) throw new ApiError(415, 'Upload a binary file.');
      try {
        validateFile({ type: input.type, size: bytes.length });
      } catch (e) {
        throw new ApiError(422, (e as Error).message);
      }
      verifyFileSignature(bytes, input.type);
      const existing = await db.bucket.find({ 'metadata.publicId': input.id }).next();
      if (existing) {
        if (existing.metadata?.ownerId !== user.id || existing.metadata?.projectId !== p.id)
          throw new ApiError(409, 'This file ID is already in use.');
        return {
          id: input.id,
          name: existing.filename,
          type: existing.metadata.type,
          size: existing.length,
          createdAt: existing.uploadDate.toISOString(),
          updatedAt: existing.uploadDate.toISOString(),
        };
      }
      const stream = db.bucket.openUploadStream(input.name, {
        metadata: {
          publicId: input.id,
          projectId: p.id,
          ownerId: user.id,
          type: input.type,
        },
      });
      stream.end(bytes);
      await once(stream, 'finish');
      const now = new Date().toISOString();
      return {
        id: input.id,
        name: input.name,
        type: input.type,
        size: bytes.length,
        createdAt: now,
        updatedAt: now,
      };
    },
  );
  async function assetForUser(id: string, user: UserDocument) {
    const file = await db.bucket.find({ 'metadata.publicId': z.string().uuid().parse(id) }).next();
    if (!file) throw new ApiError(404, 'File not found.');
    await memberProject(db, String(file.metadata?.projectId), user);
    if (!file.metadata?.feedbackId && file.metadata?.ownerId !== user.id)
      throw new ApiError(404, 'File not found.');
    if (
      file.metadata?.feedbackId &&
      !(await db.feedback.findOne({
        _id: String(file.metadata.feedbackId),
        projectId: String(file.metadata.projectId),
      }))
    )
      throw new ApiError(404, 'File not found.');
    return file;
  }
  app.get<{ Params: { id: string } }>('/v1/assets/:id', async (req, reply) => {
    const { user } = await authenticated(req.headers);
    const file = await assetForUser(req.params.id, user);
    reply.header(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
    );
    reply.type(String(file.metadata?.type || 'application/octet-stream'));
    return reply.send(db.bucket.openDownloadStream(file._id));
  });
  app.delete<{ Params: { id: string } }>('/v1/assets/:id', async (req) => {
    const { user } = await authenticated(req.headers),
      file = await assetForUser(req.params.id, user);
    if (file.metadata?.feedbackId || file.metadata?.ownerId !== user.id)
      throw new ApiError(403, 'Delete attached files through their feedback thread.');
    await db.bucket.delete(file._id);
    return { ok: true };
  });
  if (!config.serverless)
    app.get('/v1/live', { websocket: true }, (socket) => {
      let authorized = false,
        pending = false;
      const timeout = setTimeout(() => {
        if (!authorized) socket.close(1008, 'Authentication required');
      }, 5000);
      let token = '';
      let lastPing = 0;
      socket.on('close', () => clearTimeout(timeout));
      socket.on('message', (raw) => {
        void (async () => {
          let msg: unknown;
          try {
            msg = JSON.parse(raw.toString());
          } catch {
            socket.close(1008, 'Invalid message');
            return;
          }
          const frame = z
            .object({
              type: z.enum(['authenticate', 'ping']),
              token: z.string().max(100).optional(),
            })
            .safeParse(msg);
          if (!frame.success) {
            socket.close(1008, 'Invalid message');
            return;
          }
          try {
            if (!authorized) {
              if (frame.data.type !== 'authenticate' || !frame.data.token || pending) {
                socket.close(1008, 'Authentication required');
                return;
              }
              pending = true;
              token = frame.data.token;
              const { user, session } = await auth.authenticate(token);
              if (socket.readyState !== 1) return;
              authorized = true;
              clearTimeout(timeout);
              hub.add(socket, user.id, session._id);
              socket.send(JSON.stringify({ type: 'ready' }));
            } else {
              if (frame.data.type !== 'ping') {
                socket.close(1008, 'Invalid message');
                return;
              }
              await auth.authenticate(token);
              if (Date.now() - lastPing < 1000) {
                socket.close(1008, 'Too many messages');
                return;
              }
              lastPing = Date.now();
              socket.send(JSON.stringify({ type: 'pong' }));
            }
          } catch (e) {
            socket.close(
              e instanceof ApiError && e.statusCode === 401 ? 1008 : 1013,
              e instanceof ApiError && e.statusCode === 401
                ? 'Session ended'
                : 'Temporary server failure',
            );
          }
        })();
      });
    });
  const cleanup = !config.serverless
    ? setInterval(() => {
        void (async () => {
          const old = await db.bucket
            .find({
              'metadata.feedbackId': { $exists: false },
              uploadDate: { $lt: new Date(Date.now() - 86400000) },
            })
            .limit(100)
            .toArray();
          for (const file of old) {
            const referenced = await db.feedback.findOne({
              $or: [
                { 'attachments.id': file.metadata?.publicId },
                { 'screenshot.id': file.metadata?.publicId },
              ],
            });
            if (!referenced) await db.bucket.delete(file._id);
          }
        })().catch((e) => app.log.error({ err: e }, 'Asset cleanup failed'));
      }, 3600000)
    : undefined;
  cleanup?.unref();
  app.addHook('preClose', async () => {
    hub.close();
  });
  app.addHook('onClose', async () => {
    clearInterval(cleanup);
    if (!options.client) await client.close();
  });
  return { app, db, auth, hub };
}
function verifyFileSignature(bytes: Buffer, type: string) {
  let valid = true;
  if (type === 'image/png')
    valid = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (type === 'image/jpeg') valid = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (type === 'image/gif') valid = /^GIF8[79]a/.test(bytes.subarray(0, 6).toString('ascii'));
  if (type === 'image/webp')
    valid =
      bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP';
  if (type === 'application/pdf') valid = bytes.subarray(0, 5).toString() === '%PDF-';
  if (!valid) throw new ApiError(422, 'The file contents do not match its declared file type.');
}
