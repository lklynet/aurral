import { test } from "node:test";
import assert from "node:assert/strict";
import "./client.js";
import "./entry.js";
import "./welcome.js";
import "./api.js";
import {
  welcomeArtists,
  insertRelatedArtists,
} from "../../../../frontend/src/utils/welcomeArtists.ts";
import { DISCOVERY_FEEDBACK_LIMIT } from "../../../../lib/discoveryFeedback.ts";
globalThis.AurralShared = { welcomeArtists, insertRelatedArtists, DISCOVERY_FEEDBACK_LIMIT };
function app(boot, answer, host = {}) {
  return globalThis.AurralClient.create(async (path, method, body) => {
    if (path === "/health/bootstrap") return { status: 200, data: boot };
    return { status: 200, data: await answer(path, method, body) };
  }, host);
}
await test("an active session cannot submit login credentials and guests cannot request account data", async () => {
  const calls = [];
  const boot = { authRequired: true, oidcOnly: true, oidcEnabled: true };
  const send = app(boot, (path) => calls.push(path), {
    credentials() {
      throw Error("No password expected");
    },
  });
  assert.match(await send("session"), /^guest/);
  assert.match(await send("welcome\thistory"), /^error/);
  assert.match(await send("auth\tlogin"), /^invalid\tPassword sign-in/);
  boot.user = { id: 42 };
  assert.match(await send("session"), /^session/);
  assert.match(await send("auth\tlogin"), /^error\tAlready/);
  assert.deepEqual(calls, []);
});
await test("link approval uses the provider session and never sends the local secret or code to the server", async () => {
  const calls = [],
    steps = [];
  const hubOrigin = "https://example.invalid";
  let linked = false;
  const send = app(
    { onboardingRequired: true },
    (path, method, body) => {
      calls.push({ path, method, body });
      if (path === "/onboarding/hub-link") {
        if (method === "POST") return { state: "pending", origin: hubOrigin, code: "link" };
        return { state: linked ? "linked" : "none", origin: hubOrigin, handle: "guest" };
      }
      if (path === "/filesystem/browse") return { suggestedDownloadFolder: "/lab" };
      if (path === "/onboarding/complete") return { token: "session" };
    },
    {
      credentials: () => ({
        email: "guest@example.invalid",
        code: "123456",
        handle: "guest",
        username: "local",
        password: "private",
      }),
      replaceSession: () => {},
      account: (op, origin, fields) => {
        assert.equal(origin, hubOrigin);
        steps.push(op);
        if (op === "approve") {
          linked = true;
          assert.equal(fields.code, "link");
        }
        return { ok: true, handle: op === "handle" ? "guest" : "" };
      },
    },
  );
  await send("session");
  assert.match(await send("auth\twelcome"), /^verify/);
  assert.equal(await send("auth\tverify"), "handle");
  assert.equal(await send("auth\thandle"), "linked\tguest\tguest");
  assert.equal(await send("auth\tlinked"), "folder\t/lab");
  assert.equal(await send("auth\tfinish"), "authenticated\twelcome");
  assert.deepEqual(calls.at(-1).body, {
    authUser: "local",
    useHubAccount: true,
    downloadFolderPath: undefined,
  });
  assert.deepEqual(steps, ["welcome", "verify", "handle", "approve"]);
  assert.doesNotMatch(JSON.stringify(calls), /private|123456/);
});
await test("rejected account approval discards the pending link", async () => {
  const methods = [];
  const send = app(
    { onboardingRequired: true },
    (_, method) => {
      methods.push(method);
      return { origin: "https://example.invalid", state: "pending", code: "link" };
    },
    { account: (op) => ({ ok: op !== "approve", handle: "listener" }) },
  );
  await send("session");
  assert.match(await send("auth\tconnect-google"), /^invalid/);
  assert.deepEqual(methods, ["GET", "POST", "DELETE"]);
  assert.match(await send("auth\tfinish"), /^error/);
});
await test("an artist search, related recommendations and history navigation preserve selected artists", async () => {
  const calls = [];
  const send = app({ user: { role: "listener", id: 23 } }, (path, method, body) => {
    calls.push({ path, method, body });
    if (path.startsWith("/search?"))
      return { scope: "artist", items: [{ id: "new", name: "New" }] };
    if (path.startsWith("/artists/"))
      return {
        artists: [
          welcomeArtists[0],
          { id: "new", name: "New" },
          { id: "another", name: "Another" },
        ],
      };
    if (path === "/plex") return { connected: false };
  });
  await send("session");
  assert.equal(await send("welcome\thistory"), "history\tspotify\tyoutube\tlistenbrainz");
  assert.match(await send("welcome\tsearch\tNew"), /\nNew\tnew/);
  const result = await send("welcome\tpick\tnew");
  assert.match(result, /^grid\t1\t/);
  assert.equal(result.split("\n").length, 18);
  assert.match(await send("welcome\tsearch\t"), /\nNew\tnew\t[0-9]+\ttrue/);
  assert.equal(await send("welcome\tsave"), "finished");
  assert.deepEqual(calls.at(-1), {
    path: "/discover/feedback/artists",
    method: "POST",
    body: { artists: [{ id: "new", name: "New" }] },
  });
  await send("welcome\tsave");
  assert.equal(calls.filter((c) => c.method === "POST").length, 1);
});
