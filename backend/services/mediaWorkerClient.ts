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
  return (
    requester !== null &&
    !process.env.AURRAL_BACKGROUND_WORKER_GROUP &&
    process.env.NODE_ENV !== "test" &&
    process.env.AURRAL_TEST_SERVER !== "1"
  );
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
  if (!requester) {
    return Promise.reject(new Error("Media worker is not ready"));
  }
  return requester(`media:${command}`, args, { timeoutMs }) as Promise<CommandResult<Command>>;
}
