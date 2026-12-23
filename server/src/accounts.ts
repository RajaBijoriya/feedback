import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { accountId, accountSchema } from '../../shared/accounts';
import { tokenHash } from './auth';
import { type Database, publicDocument } from './database';
import { ApiError } from './errors';

interface Credential {
  _id: string;
  salt: string;
  digest: string;
  version: 1;
  name: string;
}
let running = 0;
async function derive(password: string, salt: string) {
  if (running >= 3) throw new ApiError(503, 'Sign-in is busy. Try again in a moment.');
  running++;
  try {
    return await new Promise<Buffer>((resolve, reject) =>
      scrypt(
        password,
        Buffer.from(salt, 'hex'),
        64,
        { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
        (err, key) => (err ? reject(err) : resolve(key)),
      ),
    );
  } finally {
    running--;
  }
}
export async function accountSession(db: Database, days: number, body: unknown) {
  const input = accountSchema.parse(body);
  const credentials = db.db.collection<Credential>('account_credentials');
  const username = input.username;
  const stored = input.register ? null : await credentials.findOne({ _id: username });
  const salt = stored?.salt ?? randomBytes(16).toString('hex');
  const digest = await derive(input.password, salt);
  if (input.register) {
    try {
      await credentials.insertOne({
        _id: username,
        salt,
        digest: digest.toString('hex'),
        version: 1,
        name: input.name!,
      });
    } catch (e) {
      if ((e as { code?: number }).code === 11000)
        throw new ApiError(409, 'Username already taken. Try another or log in.');
      throw e;
    }
  } else if (
    !stored ||
    stored.version !== 1 ||
    !timingSafeEqual(digest, Buffer.from(stored.digest, 'hex'))
  ) {
    throw new ApiError(401, 'Incorrect username or password.');
  }
  const now = new Date(),
    stamp = now.toISOString(),
    id = randomUUID(),
    email = accountId(username);
  const user = await db.users.findOneAndUpdate(
    { email },
    {
      $setOnInsert: {
        _id: id,
        id,
        email,
        name: stored?.name ?? input.name!,
        createdAt: stamp,
        updatedAt: stamp,
      },
    },
    { upsert: true, returnDocument: 'after' },
  );
  if (!user) throw new ApiError(503, 'Account unavailable. Try logging in again.');
  const token = randomBytes(32).toString('base64url'),
    expiresAt = new Date(now.getTime() + days * 86400000);
  await db.sessions.insertOne({
    _id: tokenHash(token),
    userId: user.id,
    createdAt: now,
    expiresAt,
  });
  return { user: publicDocument(user), token, expiresAt: expiresAt.toISOString() };
}
