import { createHash, createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { Database, SessionDocument, UserDocument } from './database';
import type { Config } from './config';
import type { Mailer } from './mail';
import { ApiError } from './errors';
export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
export const emailKey = (email: string) => email.trim().toLowerCase();
export class AuthService {
  constructor(
    private db: Database,
    private config: Config,
    private mail: Mailer,
  ) {}
  private codeHash(email: string, code: string) {
    return createHmac('sha256', this.config.authSecret).update(`${email}:${code}`).digest('hex');
  }
  async requestCode(rawEmail: string) {
    if (emailKey(rawEmail).endsWith('.invalid'))
      throw new ApiError(422, 'Use a valid email address.');
    const email = emailKey(rawEmail),
      now = new Date(),
      code = randomInt(0, 1000000).toString().padStart(6, '0');
    const bucket = `${email}:${Math.floor(now.getTime() / 3600000)}`;
    const limit = await this.db.db
      .collection<{
        _id: string;
        count: number;
        expiresAt: Date;
      }>('auth_email_limits')
      .findOneAndUpdate(
        { _id: bucket },
        {
          $inc: { count: 1 },
          $setOnInsert: { expiresAt: new Date(now.getTime() + 7200000) },
        },
        { upsert: true, returnDocument: 'after' },
      );
    if (!limit || limit.count > 10) return;
    try {
      const challenge = await this.db.challenges.findOneAndUpdate(
        {
          _id: email,
          $or: [
            { lastSentAt: { $lte: new Date(now.getTime() - 60000) } },
            { lastSentAt: { $exists: false } },
          ],
        },
        {
          $set: {
            hash: this.codeHash(email, code),
            attempts: 0,
            expiresAt: new Date(now.getTime() + 10 * 60000),
            lastSentAt: now,
          },
        },
        { upsert: true, returnDocument: 'after' },
      );
      if (!challenge) return;
    } catch (e) {
      if ((e as { code?: number }).code === 11000) return;
      throw e;
    }
    try {
      await this.mail.send(
        email,
        'Your FeedbackHub sign-in code',
        `Your FeedbackHub sign-in code is ${code}. It expires in 10 minutes. If you did not request it, ignore this email. Never share this code.`,
      );
    } catch {
      await this.db.challenges.deleteOne({
        _id: email,
        hash: this.codeHash(email, code),
      });
      throw new ApiError(
        503,
        'Sign-in email could not be delivered. Ask the workspace administrator to check the email service.',
      );
    }
  }
  async verify(rawEmail: string, code: string, name: string) {
    if (emailKey(rawEmail).endsWith('.invalid'))
      throw new ApiError(422, 'Use a valid email address.');
    const email = emailKey(rawEmail),
      now = new Date();
    const challenge = await this.db.challenges.findOneAndUpdate(
      { _id: email, expiresAt: { $gt: now }, attempts: { $lt: 5 } },
      { $inc: { attempts: 1 } },
      { returnDocument: 'after' },
    );
    if (!challenge || challenge.hash !== this.codeHash(email, code))
      throw new ApiError(401, 'The code is invalid or expired. Request a new code.');
    const consumed = await this.db.challenges.findOneAndDelete({
      _id: email,
      hash: challenge.hash,
      expiresAt: { $gt: now },
      attempts: { $lte: 5 },
    });
    if (!consumed) throw new ApiError(401, 'The code was already used. Request a new code.');
    const stamp = now.toISOString(),
      id = randomUUID();
    let user = await this.db.users.findOneAndUpdate(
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
      { upsert: true, returnDocument: 'after' },
    );
    if (!user) throw new ApiError(500, 'Could not create your reviewer profile.');
    const token = randomBytes(32).toString('base64url'),
      expiresAt = new Date(now.getTime() + this.config.sessionDays * 86400000);
    await this.db.sessions.insertOne({
      _id: tokenHash(token),
      userId: user.id,
      expiresAt,
      createdAt: now,
    });
    await this.db.projects.updateMany(
      { members: { $elemMatch: { email, status: 'invited' } } },
      {
        $set: {
          'members.$[member].status': 'active',
          'members.$[member].userId': user.id,
          'members.$[member].name': user.name,
          'members.$[member].updatedAt': stamp,
          updatedAt: stamp,
        },
        $inc: { revision: 1 },
      },
      { arrayFilters: [{ 'member.email': email, 'member.status': 'invited' }] },
    );
    user = (await this.db.users.findOne({ _id: user.id }))!;
    return { token, expiresAt: expiresAt.toISOString(), user };
  }
  async authenticate(token: string): Promise<{ session: SessionDocument; user: UserDocument }> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new ApiError(401, 'Sign in to continue.');
    const session = await this.db.sessions.findOne({
      _id: tokenHash(token),
      expiresAt: { $gt: new Date() },
    });
    if (!session) throw new ApiError(401, 'Your session expired. Sign in again.');
    const user = await this.db.users.findOne({ _id: session.userId });
    if (!user) throw new ApiError(401, 'Sign in again.');
    return { session, user };
  }
}
