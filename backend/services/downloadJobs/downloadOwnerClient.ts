import type { DownloadWorker } from "./downloadWorker.ts";
import type { JsonValue } from "../jobs/queue.ts";
import { WORKER_GROUP } from "../jobs/groups.ts";
import type { DownloadOwnerCommands } from "./downloadOwnerCommands.ts";

export type DownloadOwnerStatus = ReturnType<DownloadWorker["getStatus"]> & {
  operationWorker: { running: boolean; currentLabel: JsonValue };
};

type DownloadOwnerRequester = (
  method: string,
  args: unknown[],
  options: { timeoutMs: number; startIfIdle?: boolean },
) => Promise<unknown>;

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface OwnerClientResponse {
  type: "download-owner-client-response";
  requestId: number;
  result?: unknown;
  error?: string;
  errorCode?: string | number;
  errorStatusCode?: number;
}

function isOwnerClientResponse(message: unknown): message is OwnerClientResponse {
  return (
    typeof message === "object" &&
    message !== null &&
    Reflect.get(message, "type") === "download-owner-client-response"
  );
}

type LocalDownloadOwnerHooks = {
  hasWork: () => boolean;
  getStatus: () => ReturnType<DownloadWorker["getStatus"]>;
};
type PlaylistOperationStatusReader = () => { running: boolean; currentLabel: JsonValue };

let requester: DownloadOwnerRequester | null = null;
let statusReader: () => DownloadOwnerStatus | null = () => null;
let localOwnerHooks: LocalDownloadOwnerHooks | null = null;
let localOperationStatusReader: PlaylistOperationStatusReader = () => ({
  running: false,
  currentLabel: null,
});
let localApprovalFollowUpsReader: () => boolean = () => false;
const pending = new Map<number, PendingRequest>();
let nextRequestId = 0;
let listening = false;

export function registerLocalDownloadOwner(hooks: LocalDownloadOwnerHooks) {
  localOwnerHooks = hooks;
}

export function registerLocalPlaylistOperationStatus(reader: PlaylistOperationStatusReader) {
  localOperationStatusReader = reader;
}

export function registerLocalApprovalFollowUps(reader: () => boolean) {
  localApprovalFollowUpsReader = reader;
}

export function getLocalDownloadOwnerState() {
  return {
    hasWork: () => Boolean(localOwnerHooks?.hasWork() || localApprovalFollowUpsReader()),
    getStatus: (): DownloadOwnerStatus | null =>
      localOwnerHooks
        ? { ...localOwnerHooks.getStatus(), operationWorker: localOperationStatusReader() }
        : null,
  };
}

export function isDownloadOwnerProcess() {
  return (
    process.env.NODE_ENV === "test" ||
    process.env.AURRAL_TEST_SERVER === "1" ||
    process.env.AURRAL_BACKGROUND_WORKER_GROUP === WORKER_GROUP
  );
}

export function configureDownloadOwnerClient({
  request,
  getStatus,
}: {
  request: DownloadOwnerRequester | null;
  getStatus: () => DownloadOwnerStatus | null;
}) {
  requester = request;
  statusReader = getStatus;
}

export function getDownloadOwnerStatus() {
  return statusReader() || null;
}

export type DownloadOwnerCommand = keyof DownloadOwnerCommands;
type CommandResult<Command extends DownloadOwnerCommand> = Awaited<
  ReturnType<DownloadOwnerCommands[Command]>
>;

export function sendWorkerClientRequest(
  method: string,
  args: unknown[],
  timeoutMs: number,
  label = "Download worker",
): Promise<unknown> {
  const send = process.send?.bind(process);
  if (!process.env.AURRAL_BACKGROUND_WORKER_GROUP || !process.connected || !send) {
    return Promise.reject(new Error(`${label} is not ready`));
  }
  if (!listening) {
    listening = true;
    process.on("message", (message) => {
      if (!isOwnerClientResponse(message)) return;
      const entry = pending.get(message.requestId);
      if (!entry) return;
      pending.delete(message.requestId);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(
          Object.assign(new Error(message.error), {
            ...(message.errorCode !== undefined && { code: message.errorCode }),
            ...(message.errorStatusCode !== undefined && { statusCode: message.errorStatusCode }),
          }),
        );
      } else {
        entry.resolve(message.result);
      }
    });
  }
  return new Promise<unknown>((resolve, reject) => {
    const requestId = ++nextRequestId;
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error(`${label} request timed out: ${method}`));
    }, timeoutMs);
    pending.set(requestId, { resolve, reject, timer });
    try {
      send({ type: "download-owner-client-request", requestId, method, args, timeoutMs });
    } catch (error) {
      clearTimeout(timer);
      pending.delete(requestId);
      reject(error);
    }
  });
}

export function requestDownloadOwner<Command extends DownloadOwnerCommand>(
  method: Command,
  args: Parameters<DownloadOwnerCommands[Command]>,
  { timeoutMs = 30000, startIfIdle = true }: { timeoutMs?: number; startIfIdle?: boolean } = {},
): Promise<CommandResult<Command>> {
  const result = requester
    ? requester(method, args, { timeoutMs, startIfIdle })
    : sendWorkerClientRequest(method, args, timeoutMs);
  // The owner runs exactly this command, so its IPC reply has the command's result type.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return result as Promise<CommandResult<Command>>;
}
