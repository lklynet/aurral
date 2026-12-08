import assert from "node:assert/strict";
import http from "node:http";
import { test } from "vite-plus/test";
import { createSignIn } from "../../desktop/src/signIn.ts";

const HUB_ORIGIN = "https://aurral.org";

const get = (url: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    http
      .get(url, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          body += chunk;
        });
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
      })
      .on("error", reject);
  });

test("createSignIn serves both connect and direct hub callbacks and validates the authorize URL", async () => {
  const opened: string[] = [];
  let returned = 0;
  const signIn = createSignIn({
    hubOrigin: HUB_ORIGIN,
    openExternal: async (url) => {
      opened.push(url);
    },
    onReturn: () => {
      returned += 1;
    },
  });

  const hubRedirect = await signIn.begin("/api/auth/hub/callback");
  assert.match(hubRedirect, /^http:\/\/127\.0\.0\.1:\d+\/api\/auth\/hub\/callback$/);

  const wrongPath = await get(hubRedirect.replace("/api/auth/hub/callback", "/connect/callback"));
  assert.equal(wrongPath.status, 404);

  const hubAuthUrl = `${HUB_ORIGIN}/sign-in?request=req-1&state=state-1`;
  const hubPending = signIn.finish(hubAuthUrl);
  const callback = await get(`${hubRedirect}?code=code-1&state=state-1`);
  assert.equal(callback.status, 200);
  assert.deepEqual(await hubPending, { code: "code-1", state: "state-1" });
  assert.deepEqual(opened, [hubAuthUrl]);
  assert.equal(returned, 1);

  await signIn.begin("/api/auth/hub/callback");
  assert.deepEqual(
    await signIn.finish(
      `${HUB_ORIGIN}/connect/authorize?redirect_uri=${encodeURIComponent(hubRedirect)}`,
    ),
    { error: "invalid_request" },
  );

  const connectRedirect = await signIn.begin();
  assert.match(connectRedirect, /^http:\/\/127\.0\.0\.1:\d+\/connect\/callback$/);
  const connectUrl = `${HUB_ORIGIN}/connect/authorize?redirect_uri=${encodeURIComponent(connectRedirect)}&state=s2`;
  const connectPending = signIn.finish(connectUrl);
  signIn.cancel();
  assert.deepEqual(await connectPending, { error: "cancelled" });

  const providerRedirect = await signIn.begin();
  const providerUrl = `${HUB_ORIGIN}/account/sign-in/github?desktop=1&redirect_uri=${encodeURIComponent(providerRedirect)}&code_challenge=challenge-1&state=s3`;
  const providerPending = signIn.finish(providerUrl);
  const providerCallback = await get(`${providerRedirect}?code=gh-code-1&state=s3`);
  assert.equal(providerCallback.status, 200);
  assert.match(providerCallback.body, /window\.close\(\)/);
  assert.deepEqual(await providerPending, { code: "gh-code-1", state: "s3" });
  assert.equal(opened.at(-1), providerUrl);
  assert.equal(returned, 2);

  await signIn.begin();
  assert.deepEqual(
    await signIn.finish(
      `${HUB_ORIGIN}/account/sign-in/github?redirect_uri=${encodeURIComponent(providerRedirect)}&code_challenge=challenge-1&state=s4`,
    ),
    { error: "invalid_request" },
  );

  const oidcRedirect = await signIn.begin("/api/auth/oidc/callback");
  assert.match(oidcRedirect, /^http:\/\/127\.0\.0\.1:\d+\/api\/auth\/oidc\/callback$/);
  const oidcAuthUrl = `https://music.example.com/aurral/api/auth/oidc/login?app_redirect=${encodeURIComponent(oidcRedirect)}&code_challenge=challenge-1`;
  const oidcPending = signIn.finish(oidcAuthUrl);
  const oidcCallback = await get(`${oidcRedirect}?code=oidc-code-1`);
  assert.equal(oidcCallback.status, 200);
  assert.deepEqual(await oidcPending, { code: "oidc-code-1", state: "" });
  assert.equal(opened.at(-1), oidcAuthUrl);
  assert.equal(returned, 3);

  await signIn.begin("/api/auth/oidc/callback");
  assert.deepEqual(
    await signIn.finish(
      `file:///api/auth/oidc/login?app_redirect=${encodeURIComponent(oidcRedirect)}&code_challenge=challenge-1`,
    ),
    { error: "invalid_request" },
  );
  await signIn.begin("/api/auth/oidc/callback");
  assert.deepEqual(
    await signIn.finish(
      `https://music.example.com/api/auth/oidc/login?app_redirect=${encodeURIComponent(oidcRedirect)}`,
    ),
    { error: "invalid_request" },
  );
});
