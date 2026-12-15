import { DEFAULT_PERMISSIONS } from "../../lib/permissions.ts";
import type { db } from "../../backend/config/db-sqlite.ts";
import type { RequestUser } from "../../backend/middleware/requestUser.ts";
import type { websocketService } from "../../backend/services/websocketService.ts";

export function testUser(id: number, overrides: Partial<RequestUser> = {}): RequestUser {
  return { id, username: `user-${id}`, role: "user", permissions: {}, ...overrides };
}

export function seedPlaylistOwner(database: typeof db, id: number) {
  database
    .prepare("INSERT INTO users (id,username,password_hash,permissions) VALUES (?,?,'hash',?)")
    .run(id, `owner-${id}`, JSON.stringify(DEFAULT_PERMISSIONS));
}

type WebSocketClient = Parameters<typeof websocketService.clients.add>[0];

export function testWebSocketClient(
  userId: number,
  subscriptions: string[],
  send: (message: string) => unknown,
): WebSocketClient {
  return {
    id: `client-${userId}`,
    user: {
      id: userId,
      username: `user-${userId}`,
      role: "user",
      permissions: { ...DEFAULT_PERMISSIONS, accessSettings: false },
    },
    authSource: "session",
    connectedAt: 0,
    lastSentAt: 0,
    subscriptions: new Set(subscriptions),
    ws: { readyState: 1, bufferedAmount: 0, send } as unknown as WebSocketClient["ws"],
  };
}
