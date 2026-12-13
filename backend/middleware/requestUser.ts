import type { HttpBindings } from "@hono/node-server";

export interface RequestUser {
  id: number;
  username: string;
  role: string;
  permissions: Record<string, unknown>;
  status?: string;
  isProtected?: boolean;
  roleSource?: string;
}

export interface RequestSession {
  user: RequestUser;
  expiresAt: number;
  reauthenticatedAt: number;
}

export type AppEnv = {
  Bindings: HttpBindings;
  Variables: {
    user?: RequestUser;
    session?: RequestSession;
    clientIp: string;
    peerIp: string;
    protocol: string;
    viaConnect?: boolean;
  };
};
