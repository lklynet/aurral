import { vi } from "vite-plus/test";

vi.mock(import("../../backend/services/apiClients/rateLimiter.ts"), async (importOriginal) => {
  const { default: createRateLimiter } = await importOriginal();
  return {
    default: (_minTime: number, options: Parameters<typeof createRateLimiter>[1]) =>
      createRateLimiter(0, options),
  };
});
