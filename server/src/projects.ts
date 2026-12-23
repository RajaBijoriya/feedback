import type { Database, ProjectDocument, UserDocument } from './database';
import { publicDocument } from './database';
import type { CloudCommand } from '../../shared/cloud';
import type { Mailer } from './mail';
import type { RealtimeHub } from './realtime';
import type { Config } from './config';
import { ApiError } from './errors';
import { accountSuffix } from '../../shared/accounts';
import { emailKey } from './auth';

export async function memberProject(db: Database, id: string, user: UserDocument, manage = false) {
  const p = await db.projects.findOne({
    _id: id,
    members: { $elemMatch: { userId: user.id, status: 'active' } },
  });
  if (!p) throw new ApiError(404, 'Project not found or access was removed.');
  const role = p.members.find((m) => m.userId === user.id && m.status === 'active')!.role;
  if (manage && !['owner', 'manager'].includes(role))
    throw new ApiError(403, 'Only project owners and managers can change this project.');
  return { p, role };
}
export async function projectCommand(
  db: Database,
  hub: RealtimeHub,
  mail: Mailer,
  config: Config,
  user: UserDocument,
  m: CloudCommand,
): Promise<unknown> {
  const now = new Date().toISOString();
  if (m.type === 'project.save') {
    const domains = [
      ...new Set(
        m.project.domains.map((value) => {
          const u = new URL(value);
          if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password)
            throw new ApiError(422, 'Use an HTTP or HTTPS website origin.');
          return u.origin;
        }),
      ),
    ];
    const existing = await db.projects.findOne({ _id: m.project.id });
    if (!existing) {
      if (m.expectedRevision !== undefined) throw new ApiError(404, 'Project not found.');
      const project: ProjectDocument = {
        _id: m.project.id,
        id: m.project.id,
        name: m.project.name,
        description: m.project.description,
        domains,
        environment: m.project.environment,
        status: m.project.status,
        ownerId: user.id,
        members: [
          {
            email: user.email,
            userId: user.id,
            name: user.name,
            role: 'owner',
            status: 'active',
            createdAt: now,
            updatedAt: now,
          },
        ],
        revision: 1,
        createdAt: now,
        updatedAt: now,
      };
      await db.projects.insertOne(project);
      hub.refreshUser(user.id);
      return publicDocument(project);
    }
    const { p } = await memberProject(db, existing.id, user, true);
    if (m.expectedRevision !== p.revision)
      throw new ApiError(409, 'This project changed. Refresh and try again.');
    const forbidden = await db.feedback.findOne({
      projectId: p.id,
      'anchor.origin': { $nin: domains },
    });
    if (forbidden)
      throw new ApiError(422, 'A website with feedback cannot be removed from the project.');
    const result = await db.projects.updateOne(
      { _id: p.id, revision: m.expectedRevision },
      {
        $set: {
          name: m.project.name,
          description: m.project.description,
          domains,
          environment: m.project.environment,
          status: m.project.status,
          updatedAt: now,
        },
        $inc: { revision: 1 },
      },
    );
    if (!result.modifiedCount)
      throw new ApiError(409, 'This project changed. Refresh and try again.');
    await hub.publish(p.id);
    return;
  }
  if (m.type === 'project.delete') {
    const { p, role } = await memberProject(db, m.id, user, true);
    if (role !== 'owner') throw new ApiError(403, 'Only the owner can delete a project.');
    const result = await db.projects.deleteOne({
      _id: p.id,
      revision: m.expectedRevision,
    });
    if (!result.deletedCount)
      throw new ApiError(409, 'This project changed. Refresh and try again.');
    await db.db.collection<{ _id: string }>('guest_codes').deleteOne({ _id: p.id });
    await db.feedback.deleteMany({ projectId: p.id });
    await db.db.collection('local_migrations').deleteMany({ projectId: p.id });
    const files = await db.bucket.find({ 'metadata.projectId': p.id }).toArray();
    for (const file of files) await db.bucket.delete(file._id);
    await hub.publish(
      p.id,
      p.members.flatMap((m) => (m.userId ? [m.userId] : [])),
    );
    return;
  }
  if (m.type === 'member.invite' || m.type === 'member.remove' || m.type === 'member.role') {
    const { p, role } = await memberProject(db, m.projectId, user, true),
      email = emailKey(m.email);
    const direct = email.endsWith(accountSuffix);
    if (
      m.type === 'member.invite' &&
      !direct &&
      (user.email.endsWith('@owner.invalid') ||
        user.email.endsWith(accountSuffix) ||
        email.endsWith('.invalid'))
    )
      throw new ApiError(403, 'Add a registered username or use a guest code.');
    if (email.endsWith('@guest.invalid') && m.type !== 'member.remove')
      throw new ApiError(403, 'Guests can only be reviewers.');
    const member = p.members.find((x) => x.email === email);
    if (member?.role === 'owner')
      throw new ApiError(403, 'The project owner cannot be removed or reassigned.');
    if (
      role !== 'owner' &&
      (m.type === 'member.role' ||
        (m.type === 'member.invite' && m.role === 'manager') ||
        member?.role === 'manager')
    )
      throw new ApiError(403, 'Only the owner can manage manager roles.');
    let removedUserIds: string[] = [];
    if (m.type === 'member.invite') {
      if (member) throw new ApiError(409, 'This reviewer is already a project member.');
      if (p.members.length >= 500)
        throw new ApiError(422, 'This project has reached its member limit.');
      const recipient = await db.users.findOne({ email });
      if (direct && !recipient)
        throw new ApiError(404, 'Username not found. Ask the member to register first.');
      p.members.push({
        email,
        userId: recipient?.id,
        name: recipient?.name,
        role: m.role,
        status: recipient ? 'active' : 'invited',
        createdAt: now,
        updatedAt: now,
      });
    } else {
      if (!member) throw new ApiError(404, 'Member not found.');
      if (m.type === 'member.remove') {
        removedUserIds = member.userId ? [member.userId] : [];
        p.members = p.members.filter((x) => x.email !== email);
      } else {
        member.role = m.role;
        member.updatedAt = now;
      }
    }
    const result = await db.projects.updateOne(
      { _id: p.id, revision: p.revision },
      { $set: { members: p.members, updatedAt: now }, $inc: { revision: 1 } },
    );
    if (!result.modifiedCount)
      throw new ApiError(409, 'Project members changed. Refresh and try again.');
    await hub.publish(p.id, removedUserIds);
    if (m.type === 'member.invite' && !direct) {
      try {
        await mail.send(
          email,
          `You have been invited to ${p.name} on FeedbackHub`,
          `${user.name} (${user.email}) added you to the FeedbackHub project "${p.name}" as ${m.role}. Install FeedbackHub${config.installUrl ? ` at ${config.installUrl}` : ''} and sign in with ${email} to see this project's feedback. Authorized websites: ${p.domains.join(', ')}. Only enable review on sites you are authorized to access.`,
        );
      } catch {
        return {
          warning:
            'Member added, but the invitation email could not be delivered. They can still sign in with this email to access the project.',
        };
      }
    }
    return;
  }
  if (m.type === 'profile') {
    await db.users.updateOne({ _id: user.id }, { $set: { name: m.name, updatedAt: now } });
    await db.projects.updateMany(
      { 'members.userId': user.id },
      {
        $set: {
          'members.$[member].name': m.name,
          'members.$[member].updatedAt': now,
        },
      },
      { arrayFilters: [{ 'member.userId': user.id }] },
    );
    hub.refreshUser(user.id);
    const memberships = await db.projects
      .find({ 'members.userId': user.id })
      .project<{ id: string }>({ id: 1 })
      .toArray();
    for (const p of memberships) await hub.publish(p.id);
    return;
  }
  throw new ApiError(400, 'Unsupported project operation.');
}
