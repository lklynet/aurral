import { spawn } from "node:child_process";
import * as v from "valibot";
import { UUID_REGEX } from "../../lib/uuid.ts";
import createRateLimiter from "./apiClients/rateLimiter.ts";
import { logger } from "./logger.ts";

const ACOUSTID_API_URL = "https://api.acoustid.org/v2/lookup";
const FPCALC_TIMEOUT_MS = 15_000;
const ACOUSTID_TIMEOUT_MS = 8_000;
const MIN_MATCH_SCORE = 0.8;

const acoustidLimiter = createRateLimiter(350);

let fpcalcMissing = false;

const fpcalcSchema = v.looseObject({
  duration: v.number(),
  fingerprint: v.string(),
});

const acoustidResponseSchema = v.fallback(
  v.looseObject({
    status: v.optional(v.string()),
    results: v.optional(
      v.array(
        v.looseObject({
          id: v.optional(v.string()),
          score: v.optional(v.number()),
          recordings: v.optional(
            v.array(
              v.looseObject({
                id: v.optional(v.string()),
              }),
            ),
          ),
        }),
      ),
    ),
  }),
  {},
);

export type AudioFingerprint = {
  duration: number;
  fingerprint: string;
};

export type AcoustidMatch = {
  acoustidId: string;
  score: number;
  recordingMbids: string[];
};

export type AcoustidLookupOptions = {
  apiKey?: string | null;
  fingerprintFn?: (filePath: string) => Promise<AudioFingerprint | null>;
  fetchImpl?: typeof fetch;
};

function configuredAcoustidKey(override?: string | null) {
  const key = String(override ?? process.env.ACOUSTID_API_KEY ?? "").trim();
  return key || null;
}

export async function fingerprintAudioFile(filePath: string): Promise<AudioFingerprint | null> {
  if (fpcalcMissing) return null;
  return new Promise((resolve) => {
    const child = spawn("fpcalc", ["-json", filePath], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (output.length < 131_072) output += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(null);
    }, FPCALC_TIMEOUT_MS);
    child.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.code === "ENOENT") fpcalcMissing = true;
      resolve(null);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 || !output.trim()) {
        resolve(null);
        return;
      }
      try {
        const parsed = v.safeParse(fpcalcSchema, JSON.parse(output));
        if (!parsed.success || parsed.output.duration <= 0 || !parsed.output.fingerprint) {
          resolve(null);
          return;
        }
        resolve({
          duration: Math.round(parsed.output.duration),
          fingerprint: parsed.output.fingerprint,
        });
      } catch {
        resolve(null);
      }
    });
  });
}

function parseAcoustidResults(payload: unknown): AcoustidMatch | null {
  const parsed = v.parse(acoustidResponseSchema, payload);
  if (parsed.status !== "ok" || !parsed.results?.length) return null;
  const ranked = parsed.results
    .filter((entry) => typeof entry.score === "number" && entry.score >= MIN_MATCH_SCORE)
    .toSorted((a, b) => (b.score ?? 0) - (a.score ?? 0));
  for (const best of ranked) {
    const acoustidId = String(best.id || "").trim();
    if (!UUID_REGEX.test(acoustidId)) continue;
    const recordingMbids = [
      ...new Set(
        (best.recordings ?? [])
          .map((rec) =>
            String(rec.id || "")
              .trim()
              .toLowerCase(),
          )
          .filter((id) => UUID_REGEX.test(id)),
      ),
    ];
    if (recordingMbids.length > 0) {
      return { acoustidId, score: best.score ?? 0, recordingMbids };
    }
  }
  return null;
}

export async function lookupAcoustid(
  filePath: string,
  options: AcoustidLookupOptions = {},
): Promise<AcoustidMatch | null> {
  const apiKey = configuredAcoustidKey(options.apiKey);
  if (!apiKey) return null;
  const fingerprint = await (options.fingerprintFn ?? fingerprintAudioFile)(filePath);
  if (!fingerprint) return null;

  const params = new URLSearchParams({
    client: apiKey,
    meta: "recordings",
    duration: String(fingerprint.duration),
    fingerprint: fingerprint.fingerprint,
  });
  const fetchFn = options.fetchImpl ?? fetch;
  try {
    const response = await acoustidLimiter.schedule(() =>
      fetchFn(`${ACOUSTID_API_URL}?${params.toString()}`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(ACOUSTID_TIMEOUT_MS),
      }),
    );
    if (!response.ok) return null;
    return parseAcoustidResults(await response.json());
  } catch (error) {
    logger.debug("acoustid", "AcoustID lookup skipped", {
      reason: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
