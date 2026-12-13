import { db } from "../backend/config/db-sqlite.ts";
import { reserveMetadataProviderRequest } from "../backend/services/metadataProviderBudget.ts";
import { test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { searchArtists } from "../backend/services/providers/metadataProvider.ts";
import { runInRequestContext } from "../backend/services/requestContext.ts";
import { http, HttpError } from "../lib/http.ts";

test("a metadata request that reaches its turn a moment early by the wall clock is admitted", () => {
  const baseUrl = "http://slots.invalid";
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    assert.equal(reserveMetadataProviderRequest(baseUrl, 100), 0);
    vi.advanceTimersByTime(99);
    assert.equal(reserveMetadataProviderRequest(baseUrl, 100), 0);
    vi.advanceTimersByTime(50);
    assert.equal(reserveMetadataProviderRequest(baseUrl, 100), 50);
  } finally {
    vi.useRealTimers();
  }
});

test("a shared rate limit waits out the turn another process booked, but not a clock that went back", async () => {
  const { default: createRateLimiter } =
    await import("../backend/services/apiClients/rateLimiter.ts");
  const service = "http://shared-pace.invalid";
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const limiter = createRateLimiter(1000, { shared: service });
    const startOnce = async () => {
      let startedAt = 0;
      const request = limiter.schedule(() => {
        startedAt = Date.now();
      });
      await vi.runAllTimersAsync();
      await request;
      return startedAt;
    };
    assert.equal(reserveMetadataProviderRequest(service, 1000), 0);
    const bookedAt = Date.now();
    const startedAt = await startOnce();
    assert.ok(startedAt - bookedAt >= 998, `started ${startedAt - bookedAt}ms after the booking`);

    const beforeSkewed = Date.now();
    db.prepare("UPDATE metadata_provider_budget SET next_request_at = ? WHERE base_url = ?").run(
      beforeSkewed + 60 * 60_000,
      service,
    );
    const skewedAt = await startOnce();
    assert.ok(
      skewedAt - beforeSkewed <= 1000,
      `waited ${skewedAt - beforeSkewed}ms on a stale booking`,
    );
  } finally {
    vi.useRealTimers();
  }
});

test("a rate limited search waits out Retry-After in the background and fails at once for a request", async () => {
  const sentAt: number[] = [];
  const get = vi.spyOn(http, "get").mockImplementation(async (url) => {
    sentAt.push(Date.now());
    if (sentAt.length > 2) {
      return { status: 200, statusText: "OK", headers: {}, data: { artists: [] } };
    }
    throw new HttpError(
      "Too many requests",
      { method: "GET", url },
      {
        response: {
          status: 429,
          statusText: "Too Many Requests",
          headers: { "retry-after": "30" },
          data: {},
        },
      },
    );
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setTimerTickMode("nextTimerAsync");
  try {
    await assert.rejects(
      runInRequestContext(() => searchArtists("typed", { throwOnFailure: true })),
    );
    assert.equal(sentAt.length, 1);

    assert.deepEqual((await searchArtists("scanned", { throwOnFailure: true })).items, []);
    assert.equal(sentAt.length, 3);
    assert.ok(sentAt[2]! - sentAt[1]! >= 30_000, `retried after ${sentAt[2]! - sentAt[1]!}ms`);
  } finally {
    vi.useRealTimers();
    get.mockRestore();
  }
});
