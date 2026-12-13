import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import path from "node:path";
import { isRecord } from "../../lib/isRecord.ts";
import type { DiscordActivity } from "./discordActivity.ts";

export const DISCORD_APPLICATION_ID = "1570436651749085264";

const MAX_FRAME_SIZE = 64 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 2_000;
const DEFAULT_RECONNECT_DELAY_MS = 10_000;

export type DiscordPresenceOptions = {
  clientId: string;
  socketPaths?: () => string[];
  pid?: number;
  connectTimeoutMs?: number;
  reconnectDelayMs?: number;
  now?: () => number;
};

export function discordSocketPaths(
  platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === "win32") {
    return Array.from({ length: 10 }, (_, index) => `\\\\.\\pipe\\discord-ipc-${index}`);
  }

  const dirs = [env.XDG_RUNTIME_DIR, env.TMPDIR, env.TMP, env.TEMP, "/tmp"];
  if (platform === "linux" && env.XDG_RUNTIME_DIR) {
    dirs.push(
      path.posix.join(env.XDG_RUNTIME_DIR, "app", "com.discordapp.Discord"),
      path.posix.join(env.XDG_RUNTIME_DIR, "snap.discord"),
    );
  }
  const unique = [
    ...new Set(dirs.filter((dir): dir is string => typeof dir === "string" && dir.length > 0)),
  ];
  return unique.flatMap((dir) =>
    Array.from({ length: 10 }, (_, index) => path.posix.join(dir, `discord-ipc-${index}`)),
  );
}

export const encodeDiscordFrame = (opcode: number, payload: Buffer | string) => {
  const data = typeof payload === "string" ? Buffer.from(payload) : payload;
  const frame = Buffer.alloc(8 + data.length);
  frame.writeUInt32LE(opcode, 0);
  frame.writeUInt32LE(data.length, 4);
  data.copy(frame, 8);
  return frame;
};

type FrameAction = "continue" | "close" | "ready";

const readDiscordFrame = (
  opcode: number,
  data: Buffer,
  reply: (data: Buffer) => void,
): FrameAction => {
  if (opcode === 2) return "close";
  if (opcode === 3) {
    reply(data);
    return "continue";
  }
  if (opcode !== 1) return "continue";

  let message: unknown;
  try {
    message = JSON.parse(data.toString());
  } catch {
    return "close";
  }
  if (!isRecord(message)) return "continue";
  if (message.evt === "ERROR") return "close";
  return message.cmd === "DISPATCH" && message.evt === "READY" ? "ready" : "continue";
};

export class DiscordPresence {
  #clientId: string;
  #socketPaths: () => string[];
  #pid: number;
  #connectTimeoutMs: number;
  #reconnectDelayMs: number;
  #now: () => number;
  #socket: Socket | null = null;
  #ready = false;
  #lastActivity: string | null = null;
  #nextAttempt = 0;
  #revision = 0;
  #connecting: Promise<void> | null = null;

  constructor(options: DiscordPresenceOptions | string) {
    const value = typeof options === "string" ? { clientId: options } : options;
    this.#clientId = value.clientId;
    this.#socketPaths = value.socketPaths ?? (() => discordSocketPaths());
    this.#pid = value.pid ?? process.pid;
    this.#connectTimeoutMs = value.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.#reconnectDelayMs = value.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    this.#now = value.now ?? Date.now;
  }

  get connected() {
    return this.#ready;
  }

  async update(activity: DiscordActivity | null) {
    const serialized = JSON.stringify(activity);
    if (!this.#ready) {
      if (!activity || this.#now() < this.#nextAttempt) return;
      this.#nextAttempt = this.#now() + this.#reconnectDelayMs;
      await this.#connect();
    }

    const socket = this.#socket;
    if (!this.#ready || !socket) return;
    if (serialized === this.#lastActivity) return;
    this.#writeActivity(socket, activity);
    this.#lastActivity = serialized;
  }

  disconnect() {
    this.#revision += 1;
    this.#nextAttempt = 0;
    const socket = this.#socket;
    const hadActivity = this.#lastActivity !== null && this.#lastActivity !== "null";
    this.#socket = null;
    this.#ready = false;
    this.#lastActivity = null;
    if (!socket) return;

    if (hadActivity && !socket.destroyed && socket.writable) {
      this.#writeActivity(socket, null);
      socket.end();
      socket.setTimeout(1_000, () => socket.destroy());
    } else {
      socket.destroy();
    }
  }

  #writeActivity(socket: Socket, activity: DiscordActivity | null) {
    const payload = {
      cmd: "SET_ACTIVITY",
      args: { pid: this.#pid, activity },
      nonce: randomUUID(),
    };
    this.#write(socket, 1, Buffer.from(JSON.stringify(payload)));
  }

  #write(socket: Socket, opcode: number, data: Buffer) {
    if (socket.destroyed || !socket.writable) return;
    socket.write(encodeDiscordFrame(opcode, data), (error) => {
      if (error) socket.destroy();
    });
  }

  #connect() {
    if (this.#connecting) return this.#connecting;
    const revision = this.#revision;
    const pending = this.#connectOnce(revision).finally(() => {
      if (this.#connecting === pending) this.#connecting = null;
    });
    this.#connecting = pending;
    return pending;
  }

  async #connectOnce(revision: number) {
    for (const address of this.#socketPaths()) {
      if (revision !== this.#revision) return;
      const socket = await this.#open(address, revision);
      if (!socket) continue;
      if (revision !== this.#revision || socket.destroyed) {
        socket.destroy();
        return;
      }
      this.#socket = socket;
      this.#ready = true;
      this.#lastActivity = null;
      this.#nextAttempt = 0;
      return;
    }
  }

  #open(address: string, revision: number): Promise<Socket | null> {
    return new Promise((resolve) => {
      const socket = createConnection(address);
      let buffer = Buffer.alloc(0);
      let settled = false;
      let ready = false;
      let timer: NodeJS.Timeout | null = null;

      const finish = (value: Socket | null) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (!value) socket.destroy();
        resolve(value);
      };
      const fail = () => {
        if (settled) socket.destroy();
        else finish(null);
      };

      timer = setTimeout(() => finish(null), this.#connectTimeoutMs);
      socket.setNoDelay(true);
      socket.on("connect", () => {
        if (revision !== this.#revision) {
          fail();
          return;
        }
        socket.write(
          encodeDiscordFrame(0, Buffer.from(JSON.stringify({ v: 1, client_id: this.#clientId }))),
        );
      });
      socket.on("error", fail);
      socket.on("close", () => {
        if (!settled) finish(null);
        if (this.#socket !== socket) return;
        this.#socket = null;
        this.#ready = false;
        this.#lastActivity = null;
      });
      socket.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
        while (buffer.length >= 8) {
          const opcode = buffer.readUInt32LE(0);
          const length = buffer.readUInt32LE(4);
          if (length > MAX_FRAME_SIZE) {
            fail();
            return;
          }
          if (buffer.length < 8 + length) return;
          const data = buffer.subarray(8, 8 + length);
          buffer = buffer.subarray(8 + length);
          const action = readDiscordFrame(opcode, data, (payload) =>
            socket.write(encodeDiscordFrame(4, payload)),
          );
          if (action === "close") {
            fail();
            return;
          }
          if (action === "ready" && !ready) {
            ready = true;
            socket.setTimeout(0);
            finish(socket);
          }
        }
      });
    });
  }
}
