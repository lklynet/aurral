export interface ErrorResponse {
  status?: number;
  statusText?: string;
  headers?: Record<string, string>;
  data?: unknown;
}

export interface AppError extends Error {
  code?: string | number;
  statusCode?: number;
  status?: number;
  response?: ErrorResponse;
}

export function asAppError(error: unknown): AppError | undefined {
  return error instanceof Error ? error : undefined;
}

// An error a retry answers the same way, such as a server with no endpoint to
// read, so a worker can fail it instead of spending its attempts.
export const isPermanentError = (error: unknown) =>
  typeof error === "object" && error !== null && "permanent" in error && error.permanent === true;

export function errorResponseText(
  error: AppError | undefined,
  key: "message" | "error" | "description",
): string | undefined {
  const data = error?.response?.data;
  if (typeof data !== "object" || data === null) return undefined;
  const value: unknown = Reflect.get(data, key);
  return typeof value === "string" ? value : undefined;
}
