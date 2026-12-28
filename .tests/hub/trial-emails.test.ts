import assert from "node:assert/strict";
import { afterAll, beforeEach, test } from "vite-plus/test";
import { disableConnectServer, registerConnectServer } from "../../hub/src/connect.ts";
import type { OutboundEmail } from "../../hub/src/email.ts";
import type { Bindings } from "../../hub/src/index.ts";
import { sendTrialEmails } from "../../hub/src/trialEmails.ts";
import { localHub } from "../../hub/testing.ts";
import { HUB_AUTH_ENV, resetHubTables } from "./helpers.ts";

const DAY = 86_400_000;
const START = Date.UTC(2026, 11, 1, 12);

const local = await localHub();
afterAll(() => local.dispose());
const db = local.env.DB;

let sent: OutboundEmail[] = [];
let failing = false;
const env: Bindings = {
  ...local.env,
  ...HUB_AUTH_ENV,
  HUB_ORIGIN: "https://aurral.org",
  CONNECT_DOMAIN: "aurral.dev",
  EMAIL: {
    async send(message) {
      if (failing) throw new Error("unavailable");
      sent.push(message);
      return { messageId: String(sent.length) };
    },
  },
};

beforeEach(async () => {
  sent = [];
  failing = false;
  await resetHubTables(db, [
    "connect_trial_emails",
    "connect_slugs",
    "connect_servers",
    "connect_entitlements",
    "accounts",
  ]);
});

async function addServer(name: string, slug: string, now = START) {
  const registered = await registerConnectServer(db, {
    instanceId: slug,
    ownerAccountId: name,
    slug,
    name,
    startTrial: true,
    connectDomain: "aurral.dev",
    now,
  });
  assert.equal(registered.ok, true);
}

async function startTrial(name: string, email = `${name}@example.com`) {
  const created = new Date(START).toISOString();
  await db
    .prepare(
      "INSERT INTO accounts (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)",
    )
    .bind(name, name, email, created, created)
    .run();
  await addServer(name, `${name}-music`);
}

const runDaily = async (from: number, to: number) => {
  for (let day = from; day <= to; day += 1) await sendTrialEmails(env, START + day * DAY);
};
const subjects = () => sent.map((message) => message.subject);

test("a trial gets one email before it ends and one after, naming its first address", async () => {
  await startTrial("ada");
  await addServer("ada", "ada-cabin", START + DAY);
  await runDaily(0, 10);
  assert.deepEqual(subjects(), []);

  await runDaily(11, 13);
  assert.deepEqual(subjects(), ["Your Aurral Connect trial ends December 15"]);
  assert.equal(sent[0]?.to, "ada@example.com");
  assert.match(sent[0]?.text ?? "", /ada-music\.aurral\.dev/);
  assert.match(sent[0]?.text ?? "", /https:\/\/aurral\.org\/account/);

  await runDaily(14, 30);
  assert.deepEqual(subjects().slice(1), ["Your Aurral Connect trial has ended"]);
});

test("subscribers, provider sign-ins and people who turned Connect off get nothing", async () => {
  await startTrial("paid");
  await db
    .prepare(
      "UPDATE connect_entitlements SET status = 'active', polar_subscription_id = 'sub' WHERE account_id = 'paid'",
    )
    .run();
  await startTrial("github", "github-1@users.aurral.org");
  await startTrial("off");
  await disableConnectServer(db, { instanceId: "off-music", now: START });
  await runDaily(0, 30);
  assert.deepEqual(subjects(), []);
});

test("trials that ended before reminders existed stay quiet", async () => {
  await startTrial("early");
  await runDaily(18, 20);
  assert.deepEqual(subjects(), []);
});

test("a failed send is reported and retried without blocking the others", async () => {
  await startTrial("ada");
  await startTrial("grace");
  failing = true;
  await assert.rejects(sendTrialEmails(env, START + 11 * DAY), /2 trial emails failed/);
  failing = false;
  await sendTrialEmails(env, START + 12 * DAY);
  assert.deepEqual(sent.map(({ to }) => to).sort(), ["ada@example.com", "grace@example.com"]);
});

test("overlapping runs send each email once", async () => {
  await startTrial("ada");
  const now = START + 12 * DAY;
  await Promise.all([sendTrialEmails(env, now), sendTrialEmails(env, now)]);
  assert.equal(sent.length, 1);
});
