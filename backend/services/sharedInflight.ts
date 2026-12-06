const createAbortError = () => {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
};

type InflightEntry<T = unknown> = {
  controller: AbortController;
  consumers: Set<object>;
  settled: boolean;
  promise: Promise<T> | null;
};

export type InflightRequests<T = unknown> = Map<string, InflightEntry<T>>;

const getAbortReason = (signal: AbortSignal | undefined): unknown =>
  signal?.reason || createAbortError();

export const runSharedInflight = <T>(
  inflight: InflightRequests<T>,
  key: string,
  task: (signal: AbortSignal) => T | Promise<T>,
  { signal }: { signal?: AbortSignal } = {},
): Promise<T> => {
  if (signal?.aborted) {
    return Promise.reject(getAbortReason(signal));
  }

  let entry = inflight.get(key);
  if (!entry) {
    const controller = new AbortController();
    entry = {
      controller,
      consumers: new Set(),
      settled: false,
      promise: null,
    };
    let taskResult: T | Promise<T>;
    try {
      taskResult = task(controller.signal);
    } catch (error) {
      taskResult = Promise.reject(error);
    }
    entry.promise = Promise.resolve(taskResult).finally(() => {
      entry!.settled = true;
      if (inflight.get(key) === entry) {
        inflight.delete(key);
      }
    });
    inflight.set(key, entry);
  }

  const consumer = {};
  entry.consumers.add(consumer);

  return new Promise<T>((resolve, reject) => {
    let finished = false;
    const release = () => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener("abort", onAbort);
      entry.consumers.delete(consumer);
      if (!entry.settled && entry.consumers.size === 0) {
        entry.controller.abort(createAbortError());
      }
    };
    const onAbort = () => {
      release();
      reject(getAbortReason(signal));
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    entry.promise!.then(
      (value) => {
        if (finished) return;
        release();
        resolve(value);
      },
      (error) => {
        if (finished) return;
        release();
        reject(error);
      },
    );
  });
};
