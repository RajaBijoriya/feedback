import type { WebSocket } from 'ws';
import type { Database } from './database';
export class RealtimeHub {
  private clients = new Map<WebSocket, { userId: string; sessionId: string }>();
  constructor(private db: Database) {}
  add(socket: WebSocket, userId: string, sessionId: string) {
    this.clients.set(socket, { userId, sessionId });
    socket.on('close', () => this.clients.delete(socket));
  }
  async publish(projectId: string, removedUserIds: string[] = []) {
    const p = await this.db.projects.findOne({ _id: projectId });
    const users = new Set(
      p?.members.filter((m) => m.status === 'active' && m.userId).map((m) => m.userId!) || [],
    );
    for (const [socket, client] of this.clients) {
      if (socket.readyState !== 1) continue;
      if (users.has(client.userId)) socket.send(JSON.stringify({ type: 'invalidate', projectId }));
      else if (removedUserIds.includes(client.userId))
        socket.send(JSON.stringify({ type: 'access-changed' }));
    }
  }
  refreshUser(userId: string) {
    for (const [socket, c] of this.clients)
      if (c.userId === userId && socket.readyState === 1)
        socket.send(JSON.stringify({ type: 'invalidate' }));
  }
  revoke(sessionId: string) {
    for (const [socket, c] of this.clients)
      if (c.sessionId === sessionId) socket.close(1008, 'Session ended');
  }
  close() {
    for (const socket of this.clients.keys()) socket.close(1001, 'Server closing');
    this.clients.clear();
  }
}
