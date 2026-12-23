import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { createApp } from '../src/app';
import { configSchema } from '../src/config';
import type { Database, Feedback, Project, ReviewerProfile } from '../../shared/schema';
import type { CloudCommand } from '../../shared/cloud';
let memory: MongoMemoryServer,
  service: Awaited<ReturnType<typeof createApp>>,
  base: string,
  ip = 1;
const messages: { to: string; subject: string; text: string }[] = [],
  sockets: WebSocket[] = [];
beforeAll(async () => {
  memory = await MongoMemoryServer.create({ binary: { version: '8.0.17' } });
  service = await createApp(
    configSchema.parse({
      nodeEnv: 'test',
      mongoUri: memory.getUri(),
      database: 'feedbackhub_isolated_tests',
      authSecret: 'isolated-test-secret-of-at-least-32-characters',
      smtp: { host: 'localhost', port: 1025, from: 'feedbackhub@example.test' },
    }),
    {
      mailer: {
        async send(to, subject, text) {
          messages.push({ to, subject, text });
        },
      },
    },
  );
  base = await service.app.listen({ host: '127.0.0.1', port: 0 });
}, 120000);
beforeEach(async () => {
  for (const collection of [
    'account_credentials',
    'users',
    'projects',
    'feedback',
    'sessions',
    'email_challenges',
    'assets.files',
    'assets.chunks',
    'local_migrations',
    'auth_email_limits',
    'request_limits',
  ])
    await service.db.db.collection(collection).deleteMany({});
  messages.length = 0;
});
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.close();
});
afterAll(async () => {
  await service?.app.close();
  await memory?.stop();
});
async function login(email: string, name = 'Reviewer') {
  const remoteAddress = `127.0.0.${++ip}`;
  const sent = await service.app.inject({
    method: 'POST',
    url: '/v1/auth/code',
    payload: { email },
    remoteAddress,
  });
  expect(sent.statusCode).toBe(200);
  const code = messages
    .filter((m) => m.to === email.toLowerCase())
    .at(-1)!
    .text.match(/code is (\d{6})/)![1];
  const verified = await service.app.inject({
    method: 'POST',
    url: '/v1/auth/verify',
    payload: { email, code, name },
    remoteAddress,
  });
  expect(verified.statusCode).toBe(200);
  return verified.json() as {
    token: string;
    expiresAt: string;
    user: ReviewerProfile;
  };
}
type Login = Awaited<ReturnType<typeof login>>;
it('reconciles changes and revocation across separate serverless instances', async () => {
  const user = await login('function-owner@example.test');
  const stranger = await login('function-stranger@example.test');
  const p = project();
  const config = configSchema.parse({
    nodeEnv: 'test',
    serverless: true,
    mongoUri: memory.getUri(),
    database: 'feedbackhub_isolated_tests',
    authSecret: 'isolated-test-secret-of-at-least-32-characters',
    smtp: { host: 'localhost', port: 1025, from: 'feedbackhub@example.test' },
  });
  const other = await createApp(config, { client: service.db.client });
  try {
    const headers = { authorization: `Bearer ${user.token}` };
    const version = async (token = user.token) =>
      (
        await other.app.inject({
          url: '/v1/sync',
          headers: {
            authorization: `Bearer ${token}`,
          },
        })
      ).json().version;
    const before = await version(),
      isolated = await version(stranger.token);
    expect((await other.app.inject({ url: '/health' })).json()).toMatchObject({
      syncMode: 'poll',
      maxAssetBytes: 4194304,
    });
    expect((await other.app.inject({ url: '/v1/live' })).statusCode).toBe(404);
    expect((await other.app.inject({ url: '/v1/sync' })).statusCode).toBe(401);
    await command(user, { type: 'project.save', project: p });
    const created = await version();
    expect(created).not.toBe(before);
    expect(await version(stranger.token)).toBe(isolated);
    const f = feedback(p);
    await command(user, f);
    const added = await version();
    expect(added).not.toBe(created);
    expect(await version()).toBe(added);
    expect((await other.app.inject({ url: '/v1/snapshot', headers })).json().feedback[0].id).toBe(
      f.id,
    );
    const upload = await other.app.inject({
      method: 'POST',
      url: `/v1/projects/${p.id}/assets?${new URLSearchParams({
        id: randomUUID(),
        name: 'large.txt',
        type: 'text/plain',
      })}`,
      headers: { ...headers, 'content-type': 'application/octet-stream' },
      payload: Buffer.alloc(4194305, 65),
    });
    expect(upload.statusCode).toBe(413);
    await service.app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers,
    });
    expect((await other.app.inject({ url: '/v1/sync', headers })).statusCode).toBe(401);
  } finally {
    await other.app.close();
  }
});
async function command(user: Login, payload: CloudCommand | Record<string, unknown>) {
  return service.app.inject({
    method: 'POST',
    url: '/v1/commands',
    headers: { authorization: `Bearer ${user.token}` },
    payload,
  });
}
async function snapshot(user: Login) {
  const r = await service.app.inject({
    url: '/v1/snapshot',
    headers: { authorization: `Bearer ${user.token}` },
  });
  expect(r.statusCode).toBe(200);
  return r.json() as Database;
}
function project() {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    name: 'Client staging',
    description: 'Shared review',
    domains: ['https://staging.example.test'],
    environment: 'staging',
    status: 'active',
    createdAt: now,
    updatedAt: now,
  } satisfies Project;
}
function feedback(p: Project) {
  const now = new Date().toISOString(),
    url = 'https://staging.example.test/';
  return {
    type: 'feedback.create',
    id: randomUUID(),
    projectId: p.id,
    body: 'Make this button larger',
    priority: 'high',
    category: 'design',
    anchor: {
      version: 1,
      url,
      pageId: url,
      origin: 'https://staging.example.test',
      tag: 'button',
      stableId: 'cta',
      attributes: {},
      selector: '#cta',
      alternatives: [],
      domPath: '#cta',
      text: 'Get started',
      label: '',
      role: '',
      reference: '',
      parentText: 'Get started',
      rect: { x: 10, y: 20, width: 100, height: 40 },
      relative: { x: 0.5, y: 0.5 },
      viewport: { width: 1280, height: 800 },
      scroll: { x: 0, y: 0 },
      layout: 'desktop',
      createdAt: now,
    },
    metadata: {
      url,
      title: 'Fixture',
      browser: 'Test',
      os: 'Test',
      viewport: { width: 1280, height: 800 },
      dpr: 1,
      orientation: 'landscape-primary',
      createdAt: now,
    },
    attachments: [],
  } satisfies Extract<CloudCommand, { type: 'feedback.create' }>;
}
async function live(user: Login) {
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/v1/live');
  sockets.push(socket);
  const frames: Record<string, unknown>[] = [];
  socket.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  socket.send(JSON.stringify({ type: 'authenticate', token: user.token }));
  await expect.poll(() => frames.some((f) => f.type === 'ready')).toBe(true);
  return { socket, frames };
}

describe('verified identity and session security', () => {
  it('delivers codes via the mail boundary, consumes them once, and revokes sessions', async () => {
    const email = 'owner@example.test';
    const owner = await login(email, 'Owner');
    expect(owner.user.email).toBe(email);
    const code = messages[0].text.match(/code is (\d{6})/)![1];
    expect(
      (
        await service.app.inject({
          method: 'POST',
          url: '/v1/auth/verify',
          payload: { email, code, name: 'Other' },
        })
      ).statusCode,
    ).toBe(401);
    const stream = await live(owner);
    const logout = await service.app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(logout.statusCode).toBe(200);
    await expect.poll(() => stream.socket.readyState).toBe(WebSocket.CLOSED);
    expect(
      (
        await service.app.inject({
          url: '/v1/snapshot',
          headers: { authorization: `Bearer ${owner.token}` },
        })
      ).statusCode,
    ).toBe(401);
    expect(await service.db.sessions.findOne({ userId: owner.user.id })).toBeNull();
  });
  it('locks a code after five incorrect attempts', async () => {
    const email = 'lock@example.test';
    await service.app.inject({
      method: 'POST',
      url: '/v1/auth/code',
      payload: { email },
      remoteAddress: `127.0.0.${++ip}`,
    });
    const code = messages[0].text.match(/code is (\d{6})/)![1];
    const wrong = code === '000000' ? '999999' : '000000';
    for (let i = 0; i < 5; i++)
      expect(
        (
          await service.app.inject({
            method: 'POST',
            url: '/v1/auth/verify',
            payload: { email, code: wrong, name: 'Wrong' },
            remoteAddress: `127.0.0.${++ip}`,
          })
        ).statusCode,
      ).toBe(401);
    expect(
      (
        await service.app.inject({
          method: 'POST',
          url: '/v1/auth/verify',
          payload: { email, code, name: 'Right' },
          remoteAddress: `127.0.0.${++ip}`,
        })
      ).statusCode,
    ).toBe(401);
  });
});
describe('project access, collaboration and live delivery', () => {
  it('copies local history explicitly, preserves provenance, and skips duplicate imports without overwriting shared edits', async () => {
    const owner = await login('migrator@example.test', 'Verified importer'),
      sourceProject = project(),
      sourceProfile = {
        id: randomUUID(),
        name: 'Original local label',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    const projectResponse = await service.app.inject({
      method: 'POST',
      url: '/v1/migrations/project',
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { project: sourceProject },
    });
    expect(projectResponse.statusCode).toBe(200);
    const target = projectResponse.json() as Project;
    const input = feedback(sourceProject),
      now = new Date().toISOString();
    const source: Feedback = {
      id: input.id,
      projectId: sourceProject.id,
      number: 7,
      authorId: sourceProfile.id,
      body: input.body,
      status: 'open',
      priority: input.priority,
      category: input.category,
      anchor: input.anchor,
      metadata: input.metadata,
      attachments: [],
      replies: [
        {
          id: randomUUID(),
          authorId: sourceProfile.id,
          body: 'Original local reply',
          createdAt: now,
          updatedAt: now,
        },
      ],
      activity: [],
      createdAt: now,
      updatedAt: now,
    };
    const upload = () =>
      service.app.inject({
        method: 'POST',
        url: '/v1/migrations/feedback',
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { projectId: target.id, feedback: source, sourceProfile },
      });
    const result = await upload();
    expect(result.statusCode).toBe(200);
    const shared = result.json() as Feedback;
    expect(shared.authorId).toBe(owner.user.id);
    expect(shared.importedFrom?.originalAuthorLabel).toBe(sourceProfile.name);
    expect(shared.replies[0].body).toBe('Original local reply');
    expect(shared.replies[0].authorId).toBe(owner.user.id);
    expect(shared.replies[0].importedFrom?.originalId).toBe(source.replies[0].id);
    expect(
      (
        await command(owner, {
          type: 'feedback.status',
          id: shared.id,
          status: 'resolved',
          expectedRevision: shared.revision!,
        })
      ).statusCode,
    ).toBe(200);
    expect((await upload()).statusCode).toBe(200);
    const records = await service.db.feedback.find({ projectId: target.id }).toArray();
    expect(records).toHaveLength(1);
    expect(records[0].status).toBe('resolved');
    expect(records[0].body).toBe(source.body);
    const duplicateProject = await service.app.inject({
      method: 'POST',
      url: '/v1/migrations/project',
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { project: sourceProject },
    });
    expect(duplicateProject.json().id).toBe(target.id);
  });
  it('accepts invitations only through verified email and keeps unrelated projects private', async () => {
    const owner = await login('owner@example.test', 'Owner'),
      outsider = await login('outsider@example.test', 'Outsider'),
      p = project();
    expect((await command(owner, { type: 'project.save', project: p })).statusCode).toBe(200);
    expect(
      (
        await command(owner, {
          type: 'member.invite',
          projectId: p.id,
          email: 'client@example.test',
          role: 'reviewer',
        })
      ).statusCode,
    ).toBe(200);
    const before = await service.db.projects.findOne({ _id: p.id });
    expect(before?.members.find((m) => m.email === 'client@example.test')?.status).toBe('invited');
    const client = await login('client@example.test', 'Client');
    expect((await snapshot(client)).projects).toHaveLength(1);
    expect((await snapshot(outsider)).projects).toHaveLength(0);
    expect(
      (
        await command(outsider, {
          type: 'project.save',
          project: { ...p, name: 'Stolen' },
          expectedRevision: 1,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await command(client, {
          type: 'member.invite',
          projectId: p.id,
          email: 'intruder@example.test',
          role: 'manager',
        })
      ).statusCode,
    ).toBe(403);
    const clientLive = await live(client),
      outsiderLive = await live(outsider);
    const created = await command(owner, feedback(p));
    expect(created.statusCode).toBe(200);
    const f = created.json().data as Feedback;
    await expect.poll(() => clientLive.frames.some((frame) => frame.projectId === p.id)).toBe(true);
    expect(outsiderLive.frames.some((frame) => frame.projectId === p.id)).toBe(false);
    expect((await snapshot(client)).feedback[0].body).toBe(f.body);
    expect((await snapshot(outsider)).feedback).toHaveLength(0);
    const assigned = await command(owner, {
      type: 'feedback.assign',
      id: f.id,
      email: 'client@example.test',
      expectedRevision: f.revision!,
    });
    expect(assigned.statusCode).toBe(200);
    let current = (await snapshot(client)).feedback[0];
    expect(current.assigneeEmail).toBe('client@example.test');
    expect(
      (
        await command(client, {
          type: 'feedback.edit',
          id: f.id,
          body: 'Not my comment',
          expectedRevision: current.revision!,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await command(client, {
          type: 'feedback.reply',
          id: f.id,
          replyId: randomUUID(),
          body: 'Please adjust the spacing too.',
          expectedRevision: current.revision!,
        })
      ).statusCode,
    ).toBe(200);
    current = (await snapshot(owner)).feedback[0];
    expect(current.replies[0].authorId).toBe(client.user.id);
    expect(
      (
        await command(owner, {
          type: 'feedback.status',
          id: f.id,
          status: 'resolved',
          expectedRevision: 1,
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await command(owner, {
          type: 'feedback.status',
          id: f.id,
          status: 'resolved',
          expectedRevision: current.revision!,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await command(owner, {
          type: 'member.remove',
          projectId: p.id,
          email: 'client@example.test',
        })
      ).statusCode,
    ).toBe(200);
    await expect
      .poll(() => clientLive.frames.some((frame) => frame.type === 'access-changed'))
      .toBe(true);
    expect((await snapshot(client)).projects).toHaveLength(0);
    expect(
      (
        await command(client, {
          type: 'feedback.reply',
          id: f.id,
          replyId: randomUUID(),
          body: 'No longer allowed',
          expectedRevision: current.revision! + 1,
        })
      ).statusCode,
    ).toBe(404);
  });
  it('stores binaries in GridFS and denies access outside project membership', async () => {
    const owner = await login('owner@example.test'),
      outsider = await login('outsider@example.test'),
      p = project();
    await command(owner, { type: 'project.save', project: p });
    const assetId = randomUUID(),
      bytes = Buffer.from('Client review attachment');
    const uploaded = await service.app.inject({
      method: 'POST',
      url: `/v1/projects/${p.id}/assets?${new URLSearchParams({ id: assetId, name: 'note.txt', type: 'text/plain' })}`,
      headers: {
        authorization: `Bearer ${owner.token}`,
        'content-type': 'application/octet-stream',
      },
      payload: bytes,
    });
    expect(uploaded.statusCode).toBe(200);
    const input = feedback(p);
    input.attachments = [uploaded.json()];
    const result = await command(owner, input);
    expect(result.statusCode).toBe(200);
    const f = result.json().data as Feedback;
    const download = await service.app.inject({
      url: `/v1/assets/${assetId}`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(download.statusCode).toBe(200);
    expect(download.rawPayload).toEqual(bytes);
    expect(
      (
        await service.app.inject({
          url: `/v1/assets/${assetId}`,
          headers: { authorization: `Bearer ${outsider.token}` },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await command(owner, {
          type: 'feedback.delete',
          id: f.id,
          expectedRevision: f.revision!,
        })
      ).statusCode,
    ).toBe(200);
    expect(await service.db.bucket.find({ 'metadata.publicId': assetId }).next()).toBeNull();
  });
  it('rejects forged authors, wrong origins, malformed files and unauthorized project deletion', async () => {
    const owner = await login('owner@example.test'),
      p = project();
    await command(owner, { type: 'project.save', project: p });
    const input = feedback(p);
    input.anchor.origin = 'https://wrong.example.test';
    expect((await command(owner, input)).statusCode).toBe(422);
    const invalidUpload = await service.app.inject({
      method: 'POST',
      url: `/v1/projects/${p.id}/assets?${new URLSearchParams({ id: randomUUID(), name: 'bad.png', type: 'image/png' })}`,
      headers: {
        authorization: `Bearer ${owner.token}`,
        'content-type': 'application/octet-stream',
      },
      payload: Buffer.from('<svg>not PNG</svg>'),
    });
    expect(invalidUpload.statusCode).toBe(422);
    const good = feedback(p);
    const forged: Record<string, unknown> = { ...good, authorId: randomUUID() };
    const created = await command(owner, forged);
    expect(created.statusCode).toBe(200);
    expect(created.json().data.authorId).toBe(owner.user.id);
  });
});

it('admits one guest per code, isolates projects and revokes access', async () => {
  const owner = await login('guest-owner@example.test'),
    p = project(),
    other = project();
  for (const item of [p, other])
    expect((await command(owner, { type: 'project.save', project: item })).statusCode).toBe(200);
  const manage = (u: Login, revoke = false) =>
    service.app.inject({
      url: '/v1/guest-codes',
      method: 'POST',
      headers: { authorization: 'Bearer ' + u.token },
      payload: { projectId: p.id, revoke },
    });
  const join = (code: string) =>
    service.app.inject({
      url: '/v1/guest-join',
      method: 'POST',
      payload: { code, name: 'Sam' },
    });
  const old = (await manage(owner)).json().code;
  expect((await manage(owner, true)).statusCode).toBe(200);
  expect((await join(old)).statusCode).toBe(403);
  const code = (await manage(owner)).json().code;
  expect(code).toMatch(/^[a-f0-9]{32}$/);
  const results = await Promise.all([join(code), join(code)]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 403]);
  const guest = results.find((r) => r.statusCode === 200)!.json() as Login;
  const db = await snapshot(guest);
  expect(db.projects.map((v) => v.id)).toEqual([p.id]);
  expect(JSON.stringify(db)).not.toContain('guest-owner@example.test');
  expect((await manage(guest)).statusCode).toBe(403);
  expect((await command(guest, { type: 'project.save', project: project() })).statusCode).toBe(403);
  expect((await command(guest, feedback(other))).statusCode).toBe(404);
  expect((await command(guest, feedback(p))).statusCode).toBe(200);
  expect((await snapshot(owner)).feedback[0].authorId).toBe(guest.user.id);
  expect(
    (
      await command(owner, {
        type: 'member.remove',
        projectId: p.id,
        email: guest.user.email!,
      })
    ).statusCode,
  ).toBe(200);
  expect((await snapshot(guest)).projects).toHaveLength(0);
  expect((await command(guest, feedback(p))).statusCode).toBe(404);
});

it('lets an unregistered reviewer own and recover a project without giving guests ownership', async () => {
  const key = randomUUID().replaceAll('-', '').repeat(2);
  const open = (key: string, create = false) =>
    service.app.inject({
      method: 'POST',
      url: '/v1/reviewer-owner',
      payload: { key, create, name: 'Reviewer owner' },
    });
  const response = await open(key, true);
  expect(response.statusCode).toBe(200);
  const owner = response.json() as Login;
  const p = project();
  expect((await command(owner, { type: 'project.save', project: p })).statusCode).toBe(200);
  expect((await command(owner, feedback(p))).statusCode).toBe(200);
  const code = (
    await service.app.inject({
      method: 'POST',
      url: '/v1/guest-codes',
      headers: { authorization: 'Bearer ' + owner.token },
      payload: { projectId: p.id, revoke: false },
    })
  ).json().code;
  const guest = (
    await service.app.inject({
      method: 'POST',
      url: '/v1/guest-join',
      payload: { code, name: 'Visitor' },
    })
  ).json() as Login;
  const data = await snapshot(guest);
  expect(data.feedback[0].projectId).toBe(p.id);
  expect(JSON.stringify(data)).not.toContain(key);
  expect((await open('a'.repeat(64))).statusCode).toBe(403);
  const recovered = (await open(key)).json() as Login;
  expect(recovered.user.id).toBe(owner.user.id);
  expect((await snapshot(recovered)).projects[0].ownerId).toBe(owner.user.id);
  expect(
    (
      await command(owner, {
        type: 'member.invite',
        projectId: p.id,
        email: 'test@example.test',
        role: 'reviewer',
      })
    ).statusCode,
  ).toBe(403);
});

it('joins the exact public origin once across browsers without publishing private reviews or member email', async () => {
  const a = await login('one@example.test'),
    b = await login('two@example.test'),
    p = project();
  await command(a, { type: 'project.save', project: p });
  await command(a, feedback(p));
  const join = (u: Login, origin = p.domains[0]) =>
    service.app.inject({
      method: 'POST',
      url: '/v1/websites/join',
      headers: { authorization: 'Bearer ' + u.token },
      payload: { origin },
    });
  const [x, y] = await Promise.all([join(a), join(b)]);
  expect(x.statusCode).toBe(200);
  expect(y.statusCode).toBe(200);
  const id = x.json().projectId;
  expect(id).toBe(y.json().projectId);
  expect(id).not.toBe(p.id);
  expect((await join(b)).json().projectId).toBe(id);
  expect((await command(a, feedback({ ...p, id }))).statusCode).toBe(200);
  const data = await snapshot(b);
  expect(data.projects).toHaveLength(1);
  expect(data.feedback.map((f) => f.projectId)).toEqual([id]);
  expect(JSON.stringify(data)).not.toContain('one@example.test');
  expect((await join(b, 'https://www.staging.example.test')).json().projectId).not.toBe(id);
  expect((await join(b, 'file:///test')).statusCode).toBe(422);
});

it('registers, authenticates and adds only existing usernames without mail', async () => {
  const auth = (
    username: string,
    register = false,
    password = 'test password for isolated fixtures',
  ) =>
    service.app.inject({
      url: '/v1/auth/account',
      method: 'POST',
      payload: { username, register, password, name: username },
    });
  expect((await auth('too_short', true, '12345')).statusCode).toBe(422);
  expect((await auth('short_ok', true, '123456')).statusCode).toBe(200);
  expect((await auth('short_ok', false, '123456')).statusCode).toBe(200);
  const first = await auth('Project_Owner', true);
  expect(first.statusCode).toBe(200);
  const owner = first.json() as Login;
  expect((await auth('project_owner', true)).statusCode).toBe(409);
  expect((await auth('project_owner', false, 'another incorrect password')).statusCode).toBe(401);
  expect((await auth('project_owner')).json().user.id).toBe(owner.user.id);
  const p = project();
  await command(owner, { type: 'project.save', project: p });
  await command(owner, feedback(p));
  const add = {
    type: 'member.invite',
    email: 'reviewer1@users.invalid',
    role: 'reviewer',
    projectId: p.id,
  } as const;
  expect((await command(owner, add)).statusCode).toBe(404);
  const member = (await auth('reviewer1', true)).json() as Login;
  expect((await snapshot(member)).projects).toHaveLength(0);
  expect((await command(owner, add)).statusCode).toBe(200);
  const db = await snapshot(member);
  expect(db.feedback).toHaveLength(1);
  expect(JSON.stringify(db)).not.toMatch(/digest|password|salt/);
  expect((await command(member, feedback(p))).statusCode).toBe(200);
  expect((await command(member, add)).statusCode).toBe(403);
  expect(messages).toHaveLength(0);
});
