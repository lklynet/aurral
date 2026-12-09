import fs from "node:fs";
import path from "node:path";
import type { UpdateState } from "../../lib/desktop.ts";
import { versionLabel } from "../../lib/release-version.ts";

export const RECOVERY_ACTION_ORIGIN = "https://startup-recovery.invalid";
export const LAST_STARTED_VERSION_FILE = "desktop-last-started-version";

export type RecoveryAction = "retry" | "update" | "releases" | "logs" | "quit";

export function parseRecoveryAction(url: string): RecoveryAction | null {
  if (!URL.canParse(url)) return null;
  const parsed = new URL(url);
  if (parsed.origin !== RECOVERY_ACTION_ORIGIN) return null;
  switch (parsed.pathname.replace(/^\/+/, "")) {
    case "retry":
      return "retry";
    case "update":
      return "update";
    case "releases":
      return "releases";
    case "logs":
      return "logs";
    case "quit":
      return "quit";
    default:
      return null;
  }
}

export function readLastStartedVersion(userDataPath: string): string | null {
  try {
    const value = fs
      .readFileSync(path.join(userDataPath, LAST_STARTED_VERSION_FILE), "utf8")
      .trim();
    return value || null;
  } catch {
    return null;
  }
}

export function recordSuccessfulStart(userDataPath: string, version: string): void {
  const trimmed = version.trim();
  if (!trimmed) return;
  try {
    fs.mkdirSync(userDataPath, { recursive: true });
    fs.writeFileSync(path.join(userDataPath, LAST_STARTED_VERSION_FILE), trimmed);
  } catch {}
}

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const actionLink = (action: RecoveryAction, label: string, primary = false) =>
  `<a class="btn${primary ? " primary" : ""}" href="${RECOVERY_ACTION_ORIGIN}/${action}">${escapeHtml(label)}</a>`;

function updateOffer(state: UpdateState): { text: string; action: string } {
  switch (state.status) {
    case "checking":
      return { text: "Checking for a newer version…", action: "" };
    case "available":
      return {
        text: `Aurral ${versionLabel(state.version)} is available and may contain a fix.`,
        action: actionLink("update", `Update to ${versionLabel(state.version)}`, true),
      };
    case "downloading":
      return {
        text: `Downloading Aurral ${versionLabel(state.version)} (${state.percent}%)…`,
        action: "",
      };
    case "ready":
      return {
        text: `Aurral ${versionLabel(state.version)} is ready to install.`,
        action: actionLink("update", `Restart and update`, true),
      };
    case "failed":
      return {
        text: "Couldn't check for updates right now.",
        action: actionLink("releases", "Open Releases"),
      };
    case "current":
      return {
        text: "No newer version is available yet.",
        action: actionLink("releases", "Open Releases"),
      };
    case "idle":
      return {
        text: "A newer version may already have a fix.",
        action: actionLink("update", "Check for updates"),
      };
    case "off":
      return {
        text: "Automatic updates aren't available in this build.",
        action: actionLink("releases", "Open Releases"),
      };
  }
}

export function renderStartupRecoveryHtml(input: {
  version: string;
  lastStartedVersion: string | null;
  reason: string;
  detail?: string;
  update: UpdateState;
  hasLogFile: boolean;
}): string {
  const offer = updateOffer(input.update);
  const firstRunOnVersion =
    input.lastStartedVersion !== null && input.lastStartedVersion !== input.version;
  const versionNote = firstRunOnVersion
    ? `Version ${input.version} has not completed startup yet (last working: ${input.lastStartedVersion}).`
    : `Version ${input.version}`;
  const detailBlock = input.detail?.trim()
    ? `<pre class="detail">${escapeHtml(input.detail.trim().slice(-2000))}</pre>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Aurral Recovery</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    background: #000;
    color: #fff;
    font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    display: grid;
    place-items: center;
    padding: 32px;
  }
  main {
    width: 100%;
    max-width: 520px;
    border: 1px solid #262626;
    border-radius: 12px;
    padding: 24px;
    background: #0a0a0a;
  }
  h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
  p { margin: 0 0 12px; color: #b3b3b3; }
  .meta { font-size: 12px; color: #737373; margin-bottom: 16px; }
  .offer {
    border-top: 1px solid #262626;
    border-bottom: 1px solid #262626;
    padding: 14px 0;
    margin: 16px 0;
  }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
  .btn {
    display: inline-block;
    padding: 7px 14px;
    border-radius: 8px;
    border: 1px solid #333;
    background: #171717;
    color: #fff;
    text-decoration: none;
    font-size: 13px;
    font-weight: 500;
  }
  .btn:hover { background: #262626; }
  .btn.primary { background: #fff; color: #000; border-color: #fff; }
  .btn.primary:hover { background: #e5e5e5; }
  .detail {
    margin: 12px 0 0;
    padding: 10px 12px;
    border-radius: 8px;
    background: #121212;
    border: 1px solid #262626;
    color: #d4d4d4;
    font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
    max-height: 160px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-word;
  }
</style>
</head>
<body>
  <main>
    <h1>Aurral couldn't finish starting</h1>
    <p>${escapeHtml(input.reason)}</p>
    <div class="meta">${escapeHtml(versionNote)}</div>
    ${detailBlock}
    <div class="offer">
      <p>${escapeHtml(offer.text)}</p>
      <div class="actions">
        ${offer.action}
        ${actionLink("retry", "Retry", !offer.action)}
        ${input.hasLogFile ? actionLink("logs", "Show server log") : ""}
        ${actionLink("quit", "Quit")}
      </div>
    </div>
  </main>
</body>
</html>`;
}

export const startupRecoveryDataUrl = (html: string) =>
  `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
