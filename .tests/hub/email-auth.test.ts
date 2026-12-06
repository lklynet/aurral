import assert from "node:assert/strict";
import { afterAll, beforeEach, test } from "vite-plus/test";
import type { EmailBinding, OutboundEmail } from "../../hub/src/email.ts";
import { deleteAccount } from "../../hub/src/handles.ts";
import hub, { type Bindings } from "../../hub/src/index.ts";
import { localHub, missingAuthSchema } from "../../hub/testing.ts";

const ORIGIN = "http://hub.test";
const local = await localHub();

let sentEmails: OutboundEmail[] = [];
let sendError: Error | null = null;

const emailBinding: EmailBinding = {
  send: async (message) => {
    if (sendError) throw sendError;
    sentEmails.push(message);
    return { messageId: "msg_123" };
  },
};

const env: Bindings = {
  ...local.env,
  HUB_ORIGIN: ORIGIN,
  APP_ORIGIN: "https://music.aurral.org",
  AUTH_SECRET: "a-test-secret-that-is-long-enough-for-better-auth",
  GITHUB_CLIENT_ID: "github-client",
  GITHUB_CLIENT_SECRET: "github-secret",
  EMAIL: emailBinding,
  EMAIL_FROM: "Aurral <noreply@aurral.org>",
};
afterAll(() => local.dispose());

const db = env.DB;

beforeEach(() => {
  sentEmails = [];
  sendError = null;
});

const api = (path: string, init?: RequestInit, customEnv = env) =>
  hub.request(`${ORIGIN}${path}`, init, customEnv);

const cookieJar = (response: Response, jar = new Map<string, string>()) => {
  for (const cookie of response.headers.getSetCookie()) {
    const [pair = ""] = cookie.split(";");
    const [name = "", value = ""] = pair.split("=");
    if (value) jar.set(name, value);
    else jar.delete(name);
  }
  return jar;
};

const cookieHeader = (jar: Map<string, string>) =>
  [...jar].map(([name, value]) => `${name}=${value}`).join("; ");

const form = (
  path: string,
  fields: Record<string, string>,
  opts: { jar?: Map<string, string>; headers?: Record<string, string>; customEnv?: Bindings } = {},
) =>
  api(
    path,
    {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/x-www-form-urlencoded",
        ...(opts.jar && { cookie: cookieHeader(opts.jar) }),
        ...opts.headers,
      },
      body: new URLSearchParams(fields),
    },
    opts.customEnv ?? env,
  );

const reset = () =>
  db.batch(
    [
      "verifications",
      "sessions",
      "identities",
      "connect_client_tokens",
      "connect_auth_codes",
      "connect_slugs",
      "connect_servers",
      "connect_entitlements",
      "links",
      "handles",
      "accounts",
    ].map((table) => db.prepare(`DELETE FROM ${table}`)),
  );

function extractVerifyUrl(text: string): URL {
  const match = /https?:\/\/[^\s]+/.exec(text);
  assert.ok(match, `expected verify link in email text: ${text}`);
  return new URL(match[0]);
}

test("magicLink plugin requires no extra migrations and disables direct /v1/auth magic-link endpoints", async () => {
  assert.deepEqual(await missingAuthSchema(env), []);

  const directSend = await api("/v1/auth/sign-in/magic-link", {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ email: "alice@example.com" }),
  });
  assert.equal(directSend.status, 404);

  const directVerify = await api("/v1/auth/magic-link/verify?token=abcdefghijklmnop");
  assert.equal(directVerify.status, 404);

  const withoutBinding = { ...env, EMAIL: undefined };
  const hiddenPage = await api("/account", {}, withoutBinding);
  assert.doesNotMatch(await hiddenPage.text(), /Continue with email/);
  const disabledPost = await form(
    "/account/sign-in/email",
    { email: "alice@example.com" },
    { customEnv: withoutBinding },
  );
  assert.equal(disabledPost.status, 404);
});

test("email magic-link sign-in hashes tokens, resists GET prefetch, creates an email account, preserves Connect next, and blocks replays", async () => {
  await reset();

  const signInHtml = await (await api("/account")).text();
  assert.match(signInHtml, /Continue with email/);
  assert.match(signInHtml, /Continue with GitHub/);

  for (const badEmail of [
    "not-an-email",
    "github-4242@users.aurral.org",
    "foo@sub.users.aurral.org",
  ]) {
    const res = await form("/account/sign-in/email", { email: badEmail });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/account?error=email_invalid");
  }
  assert.equal(sentEmails.length, 0);

  const connectNext =
    "/connect/authorize?client_id=hosted&redirect_uri=https%3A%2F%2Fmusic.aurral.org%2Fconnect%2Fcallback&code_challenge=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&state=state123";
  const sent = await form("/account/sign-in/email", {
    email: "  Alice@Example.COM ",
    next: connectNext,
  });
  assert.equal(sent.status, 200);
  const sentHtml = await sent.text();
  assert.match(sentHtml, /We sent a sign-in link to alice@example\.com/);
  assert.match(sentHtml, /Continue to music.aurral.org/);
  assert.doesNotMatch(sentHtml, /Use a different method/);
  assert.equal(sentEmails.length, 1);
  assert.deepEqual(sentEmails[0]?.from, { name: "Aurral", email: "noreply@aurral.org" });
  assert.equal(sentEmails[0]?.to, "alice@example.com");

  const verifyUrl = extractVerifyUrl(sentEmails[0]?.text ?? "");
  assert.equal(verifyUrl.pathname, "/account/sign-in/email/verify");
  const token = verifyUrl.searchParams.get("token");
  assert.ok(token);
  assert.equal(verifyUrl.searchParams.get("hosted"), "1");
  assert.equal(verifyUrl.searchParams.get("next"), null);

  const storedVerifications = await db
    .prepare("SELECT identifier FROM verifications")
    .all<{ identifier: string }>();
  assert.equal(storedVerifications.results.length, 1);
  assert.ok(!storedVerifications.results[0]?.identifier.includes(token));

  const prefetch1 = await api(`${verifyUrl.pathname}${verifyUrl.search}`);
  assert.equal(prefetch1.status, 200);
  assert.equal(prefetch1.headers.get("referrer-policy"), "no-referrer");
  const prefetchHtml = await prefetch1.text();
  assert.match(prefetchHtml, /Select continue to finish signing in/);

  const prefetch2 = await api(`${verifyUrl.pathname}${verifyUrl.search}`);
  assert.equal(prefetch2.status, 200);

  const verified = await form("/account/sign-in/email/verify", {
    token,
    hosted: "1",
  });
  assert.equal(verified.status, 200);
  assert.match(await verified.text(), /Return to your original tab/);
  const jar = cookieJar(verified);
  assert.ok(jar.size > 0);

  const replay = await form("/account/sign-in/email/verify", {
    token,
    hosted: "1",
  });
  assert.equal(replay.status, 303);
  assert.match(replay.headers.get("location") ?? "", /error=magic_link/);

  const resumeOriginalTab = await api(connectNext, {
    headers: { cookie: cookieHeader(jar) },
  });
  assert.equal(resumeOriginalTab.status, 200);
  assert.match(await resumeOriginalTab.text(), /Pick a handle/);

  const claimed = await form(
    "/account/handle",
    { handle: "alice_mail", next: connectNext },
    { jar },
  );
  assert.equal(claimed.status, 302);
  assert.equal(claimed.headers.get("location"), connectNext);

  const desktopNext =
    "/connect/authorize?client_id=desktop&redirect_uri=aurral%3A%2F%2Fconnect%2Fcallback&code_challenge=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&state=state456";
  sentEmails = [];
  const desktopSent = await form("/account/sign-in/email", {
    email: "alice@example.com",
    next: desktopNext,
  });
  assert.equal(desktopSent.status, 200);
  const desktopVerifyUrl = extractVerifyUrl(sentEmails[0]?.text ?? "");
  assert.equal(desktopVerifyUrl.searchParams.get("next"), desktopNext);
  assert.equal(desktopVerifyUrl.searchParams.get("hosted"), null);
  const desktopVerified = await form("/account/sign-in/email/verify", {
    token: desktopVerifyUrl.searchParams.get("token") ?? "",
    next: desktopNext,
  });
  assert.equal(desktopVerified.status, 303);
  assert.equal(desktopVerified.headers.get("location"), desktopNext);

  const accountPageRes = await api("/account", { headers: { cookie: cookieHeader(jar) } });
  assert.equal(accountPageRes.status, 200);
  assert.match(await accountPageRes.text(), /Signed in as alice@example\.com/);

  const storedAccount = await db
    .prepare("SELECT id, name, email, email_verified, image FROM accounts WHERE email = ?")
    .bind("alice@example.com")
    .first<{
      id: string;
      name: string;
      email: string;
      email_verified: number;
      image: string | null;
    }>();
  assert.ok(storedAccount);
  assert.equal(storedAccount.name, "");
  assert.equal(storedAccount.email_verified, 1);
  assert.equal(storedAccount.image, null);

  const session = await db
    .prepare("SELECT user_agent, ip_address FROM sessions WHERE account_id = ?")
    .bind(storedAccount.id)
    .first<{ user_agent: string | null; ip_address: string | null }>();
  assert.ok(session);
  assert.ok(!session.user_agent && !session.ip_address);

  sentEmails = [];
  const preDeleteLink = await form("/account/sign-in/email", { email: "alice@example.com" });
  assert.equal(preDeleteLink.status, 200);
  const preDeleteToken = extractVerifyUrl(sentEmails[0]?.text ?? "").searchParams.get("token");
  assert.ok(preDeleteToken);

  await deleteAccount(db, storedAccount.id);
  const remaining = await db
    .prepare("SELECT id FROM accounts WHERE email = ?")
    .bind("alice@example.com")
    .first("id");
  assert.equal(remaining, null);

  const remainingVerifications = await db
    .prepare("SELECT id FROM verifications")
    .all<{ id: string }>();
  assert.equal(remainingVerifications.results.length, 0);

  const postDeleteVerify = await form("/account/sign-in/email/verify", {
    token: preDeleteToken,
  });
  assert.equal(postDeleteVerify.status, 303);
  assert.equal(postDeleteVerify.headers.get("location"), "/account?error=magic_link");
  assert.equal(
    await db
      .prepare("SELECT id FROM accounts WHERE email = ?")
      .bind("alice@example.com")
      .first("id"),
    null,
  );
});

test("email magic-link sign-in handles email send failures and rate limits", async () => {
  await reset();

  sendError = new Error("E_DAILY_LIMIT_EXCEEDED");
  const failed = await form("/account/sign-in/email", { email: "bob@example.com" });
  assert.equal(failed.status, 303);
  assert.equal(failed.headers.get("location"), "/account?error=email_failed");

  const deniedLimiter = {
    limit: async () => ({ success: false }),
  };
  sentEmails = [];
  const throttled = await form(
    "/account/sign-in/email",
    { email: "bob@example.com" },
    { customEnv: { ...env, EMAIL_LIMITER: deniedLimiter } },
  );
  assert.equal(throttled.status, 303);
  assert.equal(throttled.headers.get("location"), "/account?error=email_busy");
  assert.equal(sentEmails.length, 0);
});

test("in-app email OTP sign-in, handle claim, auth config, and self-hosted CORS", async () => {
  await reset();
  const selfHostedOrigin = "http://nas.local:2875";

  const configRes = await api("/v1/connect/auth/config", {
    headers: { origin: selfHostedOrigin },
  });
  assert.equal(configRes.status, 200);
  assert.equal(configRes.headers.get("access-control-allow-origin"), selfHostedOrigin);
  const configBody = (await configRes.json()) as {
    providers: Array<{ id: string; label: string }>;
    emailEnabled: boolean;
  };
  assert.equal(configBody.emailEnabled, true);
  assert.deepEqual(
    configBody.providers.map((p) => p.id),
    ["github"],
  );

  const badOriginRes = await api("/v1/connect/auth/config", {
    headers: { origin: "javascript:alert(1)" },
  });
  assert.equal(badOriginRes.headers.get("access-control-allow-origin"), null);

  const badEmail = await api("/v1/connect/auth/email/start", {
    method: "POST",
    headers: { origin: selfHostedOrigin, "content-type": "application/json" },
    body: JSON.stringify({ email: "fake@users.aurral.org" }),
  });
  assert.equal(badEmail.status, 400);
  assert.equal(sentEmails.length, 0);

  const startRes = await api("/v1/connect/auth/email/start", {
    method: "POST",
    headers: { origin: selfHostedOrigin, "content-type": "application/json" },
    body: JSON.stringify({ email: "  InApp@Example.COM " }),
  });
  assert.equal(startRes.status, 200);
  assert.equal(sentEmails.length, 1);
  assert.equal(sentEmails[0]?.to, "inapp@example.com");
  const codeMatch = /\b(\d{3})\s?(\d{3})\b/.exec(sentEmails[0]?.text ?? "");
  assert.ok(codeMatch, `expected 6-digit OTP code in email text: ${sentEmails[0]?.text ?? ""}`);
  const otpCode = `${codeMatch[1] ?? ""}${codeMatch[2] ?? ""}`;

  const wrongCode = otpCode === "000000" ? "111111" : "000000";
  for (let i = 0; i < 4; i++) {
    const attempt = await api("/v1/connect/auth/email/verify", {
      method: "POST",
      headers: { origin: selfHostedOrigin, "content-type": "application/json" },
      body: JSON.stringify({ email: "inapp@example.com", code: wrongCode }),
    });
    assert.equal(attempt.status, 400);
    assert.equal(((await attempt.json()) as { error: string }).error, "invalid_code");
  }
  const fifthWrong = await api("/v1/connect/auth/email/verify", {
    method: "POST",
    headers: { origin: selfHostedOrigin, "content-type": "application/json" },
    body: JSON.stringify({ email: "inapp@example.com", code: wrongCode }),
  });
  assert.equal(fifthWrong.status, 400);
  assert.equal(((await fifthWrong.json()) as { error: string }).error, "code_expired");

  const lockedOut = await api("/v1/connect/auth/email/verify", {
    method: "POST",
    headers: { origin: selfHostedOrigin, "content-type": "application/json" },
    body: JSON.stringify({ email: "inapp@example.com", code: otpCode }),
  });
  assert.equal(lockedOut.status, 400);

  sentEmails = [];
  const restartRes = await api("/v1/connect/auth/email/start", {
    method: "POST",
    headers: { origin: selfHostedOrigin, "content-type": "application/json" },
    body: JSON.stringify({ email: "inapp@example.com" }),
  });
  assert.equal(restartRes.status, 200);
  const freshMatch = /\b(\d{3})\s?(\d{3})\b/.exec(sentEmails[0]?.text ?? "");
  const freshCode = `${freshMatch?.[1] ?? ""}${freshMatch?.[2] ?? ""}`;
  assert.equal(freshCode.length, 6);

  const verified = await api("/v1/connect/auth/email/verify", {
    method: "POST",
    headers: { origin: selfHostedOrigin, "content-type": "application/json" },
    body: JSON.stringify({ email: "inapp@example.com", code: freshCode }),
  });
  assert.equal(verified.status, 200);
  const verifiedBody = (await verified.json()) as {
    token: string;
    account: { id: string; handle: string | null };
  };
  assert.ok(verifiedBody.token.length >= 32);
  assert.equal(verifiedBody.account.handle, null);

  const replay = await api("/v1/connect/auth/email/verify", {
    method: "POST",
    headers: { origin: selfHostedOrigin, "content-type": "application/json" },
    body: JSON.stringify({ email: "inapp@example.com", code: freshCode }),
  });
  assert.equal(replay.status, 400);

  const checkAvail = await api("/v1/connect/handle/check?handle=music_lover", {
    headers: { authorization: `Bearer ${verifiedBody.token}` },
  });
  assert.equal(checkAvail.status, 200);
  assert.deepEqual(await checkAvail.json(), { handle: "music_lover", status: "available" });

  const checkReserved = await api("/v1/connect/handle/check?handle=admin", {
    headers: { authorization: `Bearer ${verifiedBody.token}` },
  });
  assert.equal(checkReserved.status, 200);
  assert.deepEqual(await checkReserved.json(), { handle: "admin", status: "reserved" });

  const claimRes = await api("/v1/connect/handle", {
    method: "POST",
    headers: {
      authorization: `Bearer ${verifiedBody.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ handle: "@Music_Lover" }),
  });
  assert.equal(claimRes.status, 200);
  assert.deepEqual(await claimRes.json(), { ok: true, handle: "music_lover" });

  const claimAgain = await api("/v1/connect/handle", {
    method: "POST",
    headers: {
      authorization: `Bearer ${verifiedBody.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ handle: "another_handle" }),
  });
  assert.equal(claimAgain.status, 200);
  assert.deepEqual(await claimAgain.json(), { ok: true, handle: "music_lover" });

  await api("/v1/connect/auth/email/start", {
    method: "POST",
    headers: { origin: selfHostedOrigin, "content-type": "application/json" },
    body: JSON.stringify({ email: "inapp@example.com" }),
  });
  await deleteAccount(db, verifiedBody.account.id);
  const leftoverOtp = await db
    .prepare("SELECT id FROM verifications WHERE identifier LIKE 'email-otp:%'")
    .all<{ id: string }>();
  assert.equal(leftoverOtp.results.length, 0);
});
