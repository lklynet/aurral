import { copyFile } from "node:fs/promises";
import { chromium, type Browser, type CDPSession, type Page } from "playwright";
import { writeAudioFixture } from "../helpers/flacFixture.ts";
import { requestBatches } from "./metrics.ts";
import type { startPerfApp } from "./harness.ts";

type Frontend = Awaited<ReturnType<typeof startPerfApp>>["frontend"];
export type Journey = {
  name: string;
  path: string;
  content: string;
  mobile?: true;
  action?: "play" | "scroll";
};

export const journeys: Journey[] = [
  { name: "browser discover", path: "/", content: "Perf Album 000000" },
  { name: "browser albums", path: "/library/albums", content: "Perf Album 000000" },
  { name: "browser tracks", path: "/library/tracks", content: "Perf Track 0000000" },
  { name: "browser playlist", path: "/library/playlists/:id", content: "Perf Track 0004200" },
  { name: "browser search", path: "/search?q=perf", content: "Perf Track 0000" },
  { name: "browser activity", path: "/activity/history", content: "History Song 0" },
  { name: "mobile albums", path: "/library/albums", content: "Perf Album 000000", mobile: true },
  { name: "mobile search", path: "/search?q=perf", content: "Perf Track 0000", mobile: true },
  {
    name: "browser scroll through 100 tracks",
    path: "/library/tracks",
    content: "Perf Track 0000000",
    action: "scroll",
  },
  {
    name: "browser play to first audio",
    path: "/library/tracks",
    content: "Perf Track 0000000",
    action: "play",
  },
];

// The app counts anonymous assets and signed-in requests separately. Reserve
// room for up to 90 requests per page in each window.
export function browserBatches(selected: Journey[], samples: number) {
  return requestBatches(selected, () => samples * 90);
}

async function browserWork(session: CDPSession) {
  const { metrics } = await session.send("Performance.getMetrics");
  const values = new Map(metrics.map(({ name, value }) => [name, value]));
  const requireValue = (name: string) => {
    const value = values.get(name);
    if (value === undefined) throw new Error(`Chromium did not provide ${name}`);
    return value;
  };
  return {
    scriptMs: requireValue("ScriptDuration") * 1000,
    layoutMs: (requireValue("LayoutDuration") + requireValue("RecalcStyleDuration")) * 1000,
    heapBytes: requireValue("JSHeapUsedSize"),
  };
}

async function nextPaint(page: Page) {
  return page.evaluate(
    () =>
      new Promise<number>((resolve) =>
        globalThis.requestAnimationFrame(() =>
          globalThis.requestAnimationFrame(() => resolve(performance.now())),
        ),
      ),
  );
}

async function interact(page: Page, action: Journey["action"]) {
  if (action === "play") {
    await page.evaluate(() => {
      globalThis.document.addEventListener("click", () => performance.mark("aurral-perf-start"), {
        capture: true,
        once: true,
      });
      globalThis.document.addEventListener(
        "playing",
        () => performance.mark("aurral-perf-playing"),
        {
          capture: true,
          once: true,
        },
      );
    });
    await page.getByRole("button", { name: "Play Perf Track 0000000", exact: true }).click();
    await page.waitForFunction(
      () => performance.getEntriesByName("aurral-perf-playing").length > 0,
    );
    return page.evaluate(() => performance.getEntriesByName("aurral-perf-playing")[0]!.startTime);
  }
  if (action === "scroll") {
    await page.evaluate(() => {
      performance.mark("aurral-perf-start");
      const main = globalThis.document.querySelector("main")!;
      main.scrollTop = main.scrollHeight;
    });
    // The grid virtualizes the current 100-song page. Wait for row 100 to render.
    await page.waitForFunction(() => {
      const row = globalThis.document.querySelector('main [role="row"][aria-rowindex="101"]');
      return row?.textContent?.includes("Perf Track");
    });
  }
  return nextPaint(page);
}

function watchPage(page: Page) {
  const errors: string[] = [];
  let navigated = false;
  page.on("request", (request) => {
    if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
    if (navigated)
      errors.push("Page reloaded during measurement. Check the frontend build matches the server.");
    navigated = true;
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", (response) => {
    if (response.status() >= 500 || response.status() === 429) {
      errors.push(`${response.status()} ${new URL(response.url()).pathname}`);
    }
  });
  return errors;
}

async function navigate(
  browser: Browser,
  { baseUrl, token, playlistId }: Frontend,
  journey: Journey,
) {
  const page = await browser.newPage({
    serviceWorkers: "block",
    viewport: journey.mobile ? { width: 390, height: 844 } : { width: 1366, height: 900 },
    isMobile: journey.mobile,
    hasTouch: journey.mobile,
    storageState: {
      cookies: [],
      origins: [{ origin: baseUrl, localStorage: [{ name: "auth_token", value: token }] }],
    },
  });
  page.setDefaultTimeout(15_000);
  const errors = watchPage(page);
  try {
    const session = await page.context().newCDPSession(page);
    await session.send("Performance.enable");
    await page.addInitScript(() => {
      const observer = new globalThis.PerformanceObserver((list) => {
        for (const task of list.getEntries()) {
          performance.measure("aurral-perf-long-task", {
            start: task.startTime,
            duration: task.duration,
          });
        }
      });
      observer.observe({ type: "longtask" });
    });
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === baseUrl ? route.continue() : route.abort(),
    );
    await page.routeWebSocket(
      (url) => url.host !== new URL(baseUrl).host,
      (route) => route.close(),
    );
    await page.goto(baseUrl + journey.path.replace(":id", playlistId), { waitUntil: "commit" });
    await page.waitForFunction(
      (content) => globalThis.document.querySelector("main")?.innerText.includes(content),
      journey.content,
    );
    if (journey.action) await nextPaint(page);
    const before = journey.action ? await browserWork(session) : { scriptMs: 0, layoutMs: 0 };
    const end = await interact(page, journey.action);
    const work = await browserWork(session);
    const counters = await page.evaluate((until) => {
      const start = performance.getEntriesByName("aurral-perf-start")[0]?.startTime ?? 0;
      const resources = performance
        .getEntries()
        .filter(
          (entry): entry is PerformanceResourceTiming =>
            entry instanceof PerformanceResourceTiming &&
            entry.startTime >= start &&
            entry.responseEnd <= until,
        );
      const tasks = performance
        .getEntriesByName("aurral-perf-long-task")
        .filter((task) => task.startTime >= start && task.startTime + task.duration <= until);
      return {
        ms: until - start,
        fcpMs:
          start === 0
            ? performance.getEntriesByName("first-contentful-paint")[0]?.startTime
            : undefined,
        longTasks: tasks.length,
        blockingMs: tasks.reduce((total, task) => total + Math.max(0, task.duration - 50), 0),
        nodes: globalThis.document.getElementsByTagName("*").length,
        requests: resources.length,
        apiRequests: resources.filter((entry) => new URL(entry.name).pathname.startsWith("/api/"))
          .length,
        transferBytes: resources.reduce((total, entry) => total + entry.encodedBodySize, 0),
      };
    }, end);
    if (errors.length) throw new Error(errors.slice(0, 3).join(", "));
    return {
      ...counters,
      heapBytes: work.heapBytes,
      scriptMs: work.scriptMs - before.scriptMs,
      layoutMs: work.layoutMs - before.layoutMs,
    };
  } catch (cause) {
    throw new Error([`Failed to measure ${journey.name}`, ...errors.slice(0, 3)].join(", "), {
      cause,
    });
  } finally {
    await page.close();
  }
}

export async function measureBrowser(frontend: Frontend, selected: Journey[], samples: number) {
  const browser = await chromium.launch();
  try {
    // The bootstrapped queue restores the third song. Give both the restored
    // song and the Play target real audio in the browser-only fixture.
    await writeAudioFixture(frontend.audioPath, { seconds: 90, overwrite: true });
    await copyFile(frontend.audioPath, frontend.restoredAudioPath);
    const metrics: Record<string, Awaited<ReturnType<typeof navigate>>[]> = {};
    for (const journey of selected) {
      const results = [];
      for (let i = 0; i < samples; i++) results.push(await navigate(browser, frontend, journey));
      metrics[journey.name] = results;
    }
    return metrics;
  } finally {
    await browser.close();
  }
}
