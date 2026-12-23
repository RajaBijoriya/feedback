import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Database } from './database';
import { ApiError } from './errors';

// Share request budgets across independent function instances.
export async function functionRateLimit(app: FastifyInstance, db: Database) {
  const counters = db.db.collection<{ _id: string; count: number; expiresAt: Date }>(
    'request_limits',
  );
  await counters.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  app.addHook('onRequest', async (req, reply) => {
    const path = req.routeOptions.url;
    if (!path || req.method === 'OPTIONS' || path === '/ready' || path === '/health') return;
    const auth = path === '/v1/auth/code' || path === '/v1/auth/verify';
    const max = auth ? (path === '/v1/auth/code' ? 5 : 20) : 180;
    const windowMs = auth ? 900000 : 60000;
    const now = Date.now();
    const end = (Math.floor(now / windowMs) + 1) * windowMs;
    const key = createHash('sha256')
      .update(JSON.stringify([req.ip, auth ? path : '*', end]))
      .digest('hex');
    const counter = await counters.findOneAndUpdate(
      { _id: key },
      { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date(end) } },
      { upsert: true, returnDocument: 'after' },
    );
    if (counter && counter.count > max) {
      reply.header('Retry-After', Math.ceil((end - now) / 1000));
      throw new ApiError(429, 'Too many requests. Please try again later.');
    }
  });
}
