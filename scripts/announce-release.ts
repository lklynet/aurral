import { isRecord } from "../lib/isRecord.ts";
import { env, github } from "./github.ts";

const DESCRIPTION_LIMIT = 3500;
const STABLE_ROLE_ID = "1568278696350056470";

export function formatDiscordReleaseNotes(body: string) {
  return body
    .replace(/<details>[\s\S]*?<\/details>/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function readPublishedReleaseNotes(repository: string, tag: string) {
  try {
    const response = await github(`/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`);
    const data: unknown = await response.json();
    if (!isRecord(data) || typeof data.body !== "string") return "";
    return formatDiscordReleaseNotes(data.body);
  } catch {
    return "";
  }
}

async function main() {
  const webhook = process.env.DISCORD_WEBHOOK_ANNOUNCEMENTS;
  if (!webhook) {
    console.log("DISCORD_WEBHOOK_ANNOUNCEMENTS is not set; skipping the announcement.");
    return;
  }

  const repository = env("GITHUB_REPOSITORY");
  const version = env("RELEASE_VERSION");
  const tag = process.env.TAG || `v${version}`;
  const url = `https://github.com/${repository}/releases/tag/${tag}`;
  const notes = await readPublishedReleaseNotes(repository, tag);
  const description = `**Install with Docker**

\`docker pull ghcr.io/${repository}:${version}\`
\`docker pull ghcr.io/${repository}:latest\`

${notes || `[Read the release notes on GitHub](${url}).`}`;

  const response = await fetch(webhook, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      content: `<@&${STABLE_ROLE_ID}>`,
      allowed_mentions: { roles: [STABLE_ROLE_ID] },
      embeds: [
        {
          title: `Aurral ${version} is out!`,
          url,
          description:
            description.length > DESCRIPTION_LIMIT
              ? `${description.slice(0, DESCRIPTION_LIMIT - 1)}…`
              : description,
        },
      ],
    }),
  });
  if (!response.ok)
    throw new Error(`Discord returned ${response.status}: ${await response.text()}`);
  console.log(`Announced Aurral ${version} on Discord.`);
}

if (import.meta.main) {
  await main();
}
