import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { canOfferConnect, connectTrialNotice } from "../../frontend/src/utils/connectTrial.ts";

const DAY = 86_400_000;
const END = Date.UTC(2026, 11, 31, 12);
const online = { available: true, enabled: true, state: "online" };
const offline = { ...online, state: "subscription_required" };
const trial = { status: "trial", currentPeriodEnd: END };

test("a trial is mentioned only in its last three days and after it ends", () => {
  assert.equal(connectTrialNotice(online, trial, END - 3 * DAY - 1), null);
  const ending = connectTrialNotice(online, trial, END - 3 * DAY);
  assert.match(ending?.title ?? "", /^Trial ends /);
  const ended = connectTrialNotice(offline, trial, END);
  assert.equal(ended?.title, "Connect is offline");
  assert.notEqual(ended?.key, ending?.key);
});

test("subscribers, free grants and servers without a stopped trial see nothing", () => {
  const last = END - DAY;
  assert.equal(connectTrialNotice(online, { ...trial, status: "active" }, last), null);
  assert.equal(connectTrialNotice(online, { ...trial, currentPeriodEnd: null }, last), null);
  assert.equal(connectTrialNotice({ ...online, enabled: false }, trial, last), null);
  assert.equal(connectTrialNotice(online, trial, END + DAY), null);
  assert.equal(connectTrialNotice(online, null, last), null);
});

test("Connect is offered only to servers that never used it", () => {
  const fresh = { available: true, enabled: false, slug: null };
  assert.equal(canOfferConnect(fresh), true);
  assert.equal(canOfferConnect({ ...fresh, enabled: true, slug: "home" }), false);
  assert.equal(canOfferConnect({ ...fresh, slug: "home" }), false);
  assert.equal(canOfferConnect({ ...fresh, available: false }), false);
  assert.equal(canOfferConnect(undefined), false);
});
