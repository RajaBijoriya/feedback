import { MongoClient, GridFSBucket, type Db, type Collection } from 'mongodb';
import type { Project, Feedback, ReviewerProfile, ProjectMember } from '../../shared/schema';
export interface UserDocument extends ReviewerProfile {
  _id: string;
  email: string;
}
export interface ProjectDocument extends Project {
  _id: string;
  ownerId: string;
  members: ProjectMember[];
  revision: number;
  feedbackCounter?: number;
}
export interface FeedbackDocument extends Feedback {
  _id: string;
  revision: number;
}
export interface SessionDocument {
  _id: string;
  userId: string;
  expiresAt: Date;
  createdAt: Date;
}
export interface ChallengeDocument {
  _id: string;
  hash: string;
  attempts: number;
  expiresAt: Date;
  lastSentAt: Date;
}
export class Database {
  readonly db: Db;
  readonly users: Collection<UserDocument>;
  readonly projects: Collection<ProjectDocument>;
  readonly feedback: Collection<FeedbackDocument>;
  readonly sessions: Collection<SessionDocument>;
  readonly challenges: Collection<ChallengeDocument>;
  readonly bucket: GridFSBucket;
  constructor(
    readonly client: MongoClient,
    name: string,
  ) {
    this.db = client.db(name);
    this.users = this.db.collection('users');
    this.projects = this.db.collection('projects');
    this.feedback = this.db.collection('feedback');
    this.sessions = this.db.collection('sessions');
    this.challenges = this.db.collection('email_challenges');
    this.bucket = new GridFSBucket(this.db, { bucketName: 'assets' });
  }
  async initialize() {
    await Promise.all([
      this.db.collection('guest_codes').createIndex({ digest: 1 }, { unique: true }),
      this.db.collection('guest_codes').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.projects.createIndex(
        { websiteOrigin: 1 },
        { unique: true, partialFilterExpression: { websiteOrigin: { $type: 'string' } } },
      ),
      this.users.createIndex({ email: 1 }, { unique: true }),
      this.projects.createIndex({ 'members.userId': 1, 'members.status': 1 }),
      this.projects.createIndex({ 'members.email': 1 }),
      this.feedback.createIndex({ projectId: 1, number: 1 }, { unique: true }),
      this.feedback.createIndex({ projectId: 1, 'anchor.pageId': 1 }),
      this.sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.challenges.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.db
        .collection('auth_email_limits')
        .createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.db.collection('assets.files').createIndex({ 'metadata.publicId': 1 }, { unique: true }),
      this.db.collection('assets.files').createIndex({ 'metadata.projectId': 1 }),
    ]);
  }
}
export function publicDocument<T extends { _id: unknown }>(doc: T): Omit<T, '_id'> {
  const { _id, ...result } = doc;
  void _id;
  return result;
}
