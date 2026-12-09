import { asAppError } from "./errors.ts";
import { parseNightlyVersion } from "./release-version.ts";
import { unknownList } from "./unknownList.ts";

const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const field = (value: unknown, key: string): unknown =>
  value && typeof value === "object" ? Reflect.get(value, key) : undefined;

function requireDigest(value: unknown) {
  if (typeof value !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value)) {
    throw new Error("Invalid nightly image digest");
  }
  return value;
}

function extractNightlyImageMeta(config: unknown) {
  const version = unknownList(field(config, "Env"))
    .find((item): item is string => typeof item === "string" && item.startsWith("APP_VERSION="))
    ?.slice(12);
  const parsed = parseNightlyVersion(version);
  if (!parsed || !version) throw new Error("Published nightly image has no valid version");
  const revision = field(field(config, "Labels"), "org.opencontainers.image.revision");
  const revisionSha =
    typeof revision === "string" && /^[0-9a-f]{7,40}$/i.test(revision)
      ? revision.slice(0, 7)
      : null;
  const sha = parsed.sha ?? revisionSha;
  if (!sha) throw new Error("Published nightly image has no valid revision");
  return { version, sha };
}

export async function getPublishedNightlyImage(repository: string | undefined) {
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repository || "")) {
    throw new Error("Invalid nightly image repository");
  }
  const signal = AbortSignal.timeout(15000);
  const request = async (url: string, headers: Record<string, string> = {}): Promise<unknown> => {
    const response = await fetch(url, { headers, signal });
    if (!response.ok) {
      const error: Error & { status?: number } = new Error(
        `Nightly registry request failed with ${response.status}`,
      );
      error.status = response.status;
      throw error;
    }
    return response.json();
  };
  const token = field(
    await request(`https://ghcr.io/token?service=ghcr.io&scope=repository:${repository}:pull`),
    "token",
  );
  if (typeof token !== "string" || !token) {
    throw new Error("Nightly registry authentication failed");
  }
  const headers = { Authorization: `Bearer ${token}`, Accept: MANIFEST_TYPES };
  const base = `https://ghcr.io/v2/${repository}`;
  let manifest: unknown;
  try {
    manifest = await request(`${base}/manifests/nightly`, headers);
  } catch (error) {
    if (asAppError(error)?.status === 404) return null;
    throw error;
  }
  const manifests = field(manifest, "manifests");
  if (Array.isArray(manifests)) {
    const image = unknownList(manifests).find((item) => {
      const platform = field(item, "platform");
      return field(platform, "os") === "linux" && field(platform, "architecture") === "amd64";
    });
    manifest = await request(`${base}/manifests/${requireDigest(field(image, "digest"))}`, headers);
  }
  const image = await request(
    `${base}/blobs/${requireDigest(field(field(manifest, "config"), "digest"))}`,
    headers,
  );
  return extractNightlyImageMeta(field(image, "config"));
}
