import { sendWorkerClientRequest } from "./downloadJobs/downloadOwnerClient.ts";
import { MEDIA_WORKER_GROUP, WORKER_GROUP } from "./jobs/groups.ts";
import type { MediaWorkerCommands } from "./mediaWorkerCommands.ts";

type MediaWorkerRequester = (
  method: string,
  args: unknown[],
  options: { timeoutMs: number },
) => Promise<unknown>;

let requester: MediaWorkerRequester | null = null;

export function configureMediaWorkerClient(nextRequester: MediaWorkerRequester | null) {
  requester = nextRequester;
}

export function shouldOffloadMedia() {
  if (process.env.NODE_ENV === "test" || process.env.AURRAL_TEST_SERVER === "1") {
    return false;
  }
  const workerGroup = process.env.AURRAL_BACKGROUND_WORKER_GROUP;
  if (workerGroup === MEDIA_WORKER_GROUP) {
    return false;
  }
  if (requester !== null) {
    return true;
  }
  return workerGroup === WORKER_GROUP && Boolean(process.connected && process.send);
}

export type MediaWorkerCommand = keyof MediaWorkerCommands;
type CommandResult<Command extends MediaWorkerCommand> = Awaited<
  ReturnType<MediaWorkerCommands[Command]>
>;

export function requestMediaWorker<Command extends MediaWorkerCommand>(
  command: Command,
  args: Parameters<MediaWorkerCommands[Command]>,
  { timeoutMs = 60_000 }: { timeoutMs?: number } = {},
): Promise<CommandResult<Command>> {
  const method = `media:${command}`;
  if (requester) {
    return requester(method, args, { timeoutMs }) as Promise<CommandResult<Command>>;
  }
  return sendWorkerClientRequest(method, args, timeoutMs, "Media worker") as Promise<
    CommandResult<Command>
  >;
}
