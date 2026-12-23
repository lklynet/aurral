// The experimental Mac launcher reuses Aurral's loopback callback and Discord
// client. A separate pipe keeps responses out of logs and the benchmark stream.
import { execFile } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { createSignIn } from "../../src/signIn.ts";
import { DiscordPresence, DISCORD_APPLICATION_ID } from "../../src/discordPresence.ts";
import { buildDiscordActivity } from "../../src/discordActivity.ts";
import { account } from "./account.mjs";
import { createDesktopSettings } from "../../src/desktopSettings.ts";
import { resolve } from "node:path";
export const desktopSettings = () => createDesktopSettings(resolve(".eden-blood"), "stable");
const open = promisify(execFile);
const openBrowser = async (url) => {
  await open("/usr/bin/open", [url]);
};
export function signIn(origin, openExternal = openBrowser) {
  let pending;
  const post = async (path, body) => {
    const r = await fetch(origin + "/api/auth/" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
    });
    if (!r.ok) throw Error("Sign-in failed");
    return r.json();
  };
  async function begin(provider, hubOrigin) {
    if (provider !== "oidc" && provider !== "hub") return { error: "unsupported" };
    pending?.cancel();
    const session = createSignIn({ hubOrigin: hubOrigin || "", openExternal, onReturn() {} });
    pending = session;
    try {
      const redirect = await session.begin("/api/auth/" + provider + "/callback");
      if (pending !== session) return { error: "cancelled" };
      if (provider === "oidc") {
        const verifier = randomBytes(32).toString("base64url");
        const auth = new URL("/api/auth/oidc/login", origin);
        auth.searchParams.set("app_redirect", redirect);
        auth.searchParams.set(
          "code_challenge",
          createHash("sha256").update(verifier).digest("base64url"),
        );
        const outcome = await session.finish(auth.href);
        if ("error" in outcome) return outcome;
        return await post("oidc/exchange", { code: outcome.code, code_verifier: verifier });
      }
      const start = await post("hub/desktop/start", { returnTo: redirect });
      if (pending !== session) return { error: "cancelled" };
      const outcome = await session.finish(start.authUrl);
      if ("error" in outcome || outcome.state !== start.state) return { error: "failed" };
      return await post("hub/desktop/complete", {
        code: outcome.code,
        state: outcome.state,
        verifier: start.verifier,
      });
    } catch {
      return { error: "failed" };
    } finally {
      session.cancel();
      if (pending === session) pending = undefined;
    }
  }
  async function onboarding(op, hubOrigin, fields) {
    pending?.cancel();
    const session = createSignIn({ hubOrigin, openExternal, onReturn() {} });
    pending = session;
    try {
      const bridge = {
        invoke(name, arg) {
          if (name === "signIn:begin") return session.begin();
          if (name === "signIn:finish" && pending === session) return session.finish(arg);
          throw Error("Cancelled");
        },
      };
      return await account(op, hubOrigin, fields, bridge);
    } catch {
      return { error: "failed" };
    } finally {
      session.cancel();
      if (pending === session) pending = undefined;
    }
  }
  return {
    begin,
    onboarding,
    cancel() {
      pending?.cancel();
      pending = undefined;
    },
  };
}
export function connectNative(child, origin, openExternal, settings) {
  const pipe = child.stdio[3];
  const auth = signIn(origin, openExternal);
  const discord = new DiscordPresence({ clientId: DISCORD_APPLICATION_ID, pid: child.pid });
  const input = createInterface({ input: pipe });
  pipe.on("error", () => auth.cancel());
  input.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.type === "account") {
      void auth.onboarding(message.op, message.hubOrigin, message.fields).then((result) => {
        if (pipe.writable) pipe.write(JSON.stringify({ id: message.id, ...result }) + "\n");
      });
    } else if (message.type === "authorize") {
      void auth.begin(message.provider, message.hubOrigin).then((result) => {
        if (pipe.writable)
          pipe.write(
            JSON.stringify({ id: message.id, token: result.token, error: result.error }) + "\n",
          );
      });
    } else if (message.type === "cancel") auth.cancel();
    else if (
      message.type === "setting" &&
      settings &&
      ["discordPresence", "openAtLogin", "closeToTray"].includes(message.key) &&
      typeof message.value === "boolean"
    ) {
      settings.update({ [message.key]: message.value });
    } else if (message.type === "presence") {
      if (!message.enabled) discord.disconnect();
      else
        void discord
          .update(message.track?.playing ? buildDiscordActivity(message.track) : null)
          .catch(() => {});
    }
  });
  child.once("exit", () => {
    auth.cancel();
    discord.disconnect();
    input.close();
    pipe.destroy();
  });
}
