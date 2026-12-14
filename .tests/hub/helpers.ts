import assert from "node:assert/strict";
import hub, { type Bindings } from "../../hub/src/index.ts";

export const HUB_ORIGIN = "http://hub.test";
export const HUB_AUTH_ENV = {
  HUB_ORIGIN,
  AUTH_SECRET: "a-test-secret-that-is-long-enough-for-better-auth",
  GITHUB_CLIENT_ID: "github-client",
  GITHUB_CLIENT_SECRET: "github-secret",
} as const;

export const cookieJar = (response: Response, jar = new Map<string, string>()) => {
  for (const cookie of response.headers.getSetCookie()) {
    const [pair = ""] = cookie.split(";");
    const [name = "", value = ""] = pair.split("=");
    if (value) jar.set(name, value);
    else jar.delete(name);
  }
  return jar;
};

export const cookieHeader = (jar: Map<string, string>) =>
  [...jar].map(([name, value]) => `${name}=${value}`).join("; ");

export function githubOAuthResponse(url: URL, user: () => Record<string, unknown>) {
  if (url.href === "https://github.com/login/oauth/access_token") {
    return Response.json({
      access_token: "gho_secret",
      token_type: "bearer",
      scope: "read:user",
    });
  }
  if (url.href === "https://api.github.com/user") {
    return Response.json(user());
  }
  return null;
}

export const postHubForm = (
  env: Bindings,
  path: string,
  fields: Record<string, string>,
  opts: { jar?: Map<string, string>; headers?: Record<string, string>; origin?: string } = {},
) => {
  const origin = opts.origin ?? env.HUB_ORIGIN ?? HUB_ORIGIN;
  return hub.request(
    `${origin}${path}`,
    {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/x-www-form-urlencoded",
        ...(opts.jar && { cookie: cookieHeader(opts.jar) }),
        ...opts.headers,
      },
      body: new URLSearchParams(fields),
    },
    env,
  );
};

export async function createGitHubAccount(env: Bindings, handle: string) {
  const origin = env.HUB_ORIGIN ?? HUB_ORIGIN;
  const start = await hub.request(`${origin}/account/sign-in/github`, {}, env);
  const state = new URL(start.headers.get("location") ?? "").searchParams.get("state");
  const jar = cookieJar(start);
  const callback = await hub.request(
    `${origin}/v1/auth/callback/github?code=code&state=${state}`,
    { headers: { cookie: cookieHeader(jar) } },
    env,
  );
  const authed = cookieJar(callback, jar);
  const claimed = await postHubForm(env, "/account/handle", { handle }, { jar: authed, origin });
  assert.equal(claimed.status, 302);
  const accountId = await env.DB.prepare("SELECT account_id FROM handles WHERE handle = ?")
    .bind(handle)
    .first<string>("account_id");
  assert.ok(accountId);
  return { accountId, jar: authed, handle };
}

export const resetHubTables = (db: Bindings["DB"], tables: readonly string[]) =>
  db.batch(tables.map((table) => db.prepare(`DELETE FROM ${table}`)));
