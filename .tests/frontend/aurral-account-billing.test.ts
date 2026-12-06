import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import { describeConnectBilling } from "../../frontend/src/components/aurralAccount/billingPresentation.ts";
import type { HubAccountProfile } from "../../frontend/src/hosted/connectAuth.ts";

const formatDate = (time: number) =>
  new Date(time).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });

const baseProfile = (): Pick<HubAccountProfile, "entitlement" | "billing"> => ({
  entitlement: {
    status: "none",
    active: false,
    maxServers: 3,
    currentPeriodEnd: null,
    trialAvailable: true,
    polarCustomerId: null,
    polarSubscriptionId: null,
    cancelAtPeriodEnd: false,
    billingInterval: null,
  },
  billing: {
    hasMonthlyPlan: true,
    hasYearlyPlan: true,
    portalConfigured: true,
    hasCustomerPortal: false,
    hasManagedSubscription: false,
  },
});

test("free account offers Set up Connect for admins and single Polar checkout otherwise", () => {
  const adminView = describeConnectBilling(baseProfile(), {
    canConfigureConnect: true,
    formatDate,
  });
  assert.equal(adminView.primaryAction?.kind, "setup-connect");
  assert.equal(adminView.primaryAction?.label, "Set up Connect");
  assert.equal(adminView.status, null);

  const memberView = describeConnectBilling(baseProfile(), {
    canConfigureConnect: false,
    formatDate,
  });
  assert.equal(memberView.primaryAction?.kind, "checkout");
  assert.equal(memberView.primaryAction?.label, "Subscribe to Aurral Connect");
});

test("active trial directs to Polar checkout with trial end date", () => {
  const profile = baseProfile();
  profile.entitlement.status = "trial";
  profile.entitlement.active = true;
  profile.entitlement.trialAvailable = false;
  profile.entitlement.currentPeriodEnd = Date.UTC(2026, 11, 20);

  const view = describeConnectBilling(profile, { canConfigureConnect: true, formatDate });
  assert.equal(view.label, "14-day free trial");
  assert.deepEqual(view.status, { text: "Active", tone: "ok" });
  assert.match(view.help, /Trial ends Dec 20, 2026/);
  assert.match(view.help, /Polar/);
  assert.equal(view.primaryAction?.kind, "checkout");
  assert.equal(view.primaryAction?.label, "Subscribe to Aurral Connect");
});

test("active paid plan uses Manage billing opening Polar portal", () => {
  const profile = baseProfile();
  profile.entitlement.status = "active";
  profile.entitlement.active = true;
  profile.entitlement.trialAvailable = false;
  profile.entitlement.billingInterval = "year";
  profile.entitlement.currentPeriodEnd = Date.UTC(2027, 0, 6);
  profile.billing.hasCustomerPortal = true;
  profile.billing.hasManagedSubscription = true;

  const view = describeConnectBilling(profile, { formatDate });
  assert.equal(view.label, "Yearly plan");
  assert.deepEqual(view.status, { text: "Active", tone: "ok" });
  assert.match(view.help, /\$50\/year/);
  assert.match(view.help, /Renews Jan 6, 2027/);
  assert.equal(view.primaryAction?.kind, "portal");
  assert.equal(view.primaryAction?.label, "Manage billing");
});

test("canceled-at-period-end keeps Manage billing and expired subscription retains Billing history", () => {
  const canceling = baseProfile();
  canceling.entitlement.status = "active";
  canceling.entitlement.active = true;
  canceling.entitlement.cancelAtPeriodEnd = true;
  canceling.entitlement.billingInterval = "month";
  canceling.entitlement.currentPeriodEnd = Date.UTC(2027, 0, 6);
  canceling.billing.hasCustomerPortal = true;
  canceling.billing.hasManagedSubscription = true;

  const cancelingView = describeConnectBilling(canceling, { formatDate });
  assert.deepEqual(cancelingView.status, { text: "Canceling", tone: "warning" });
  assert.match(cancelingView.help, /Remote access ends Jan 6, 2027/);
  assert.equal(cancelingView.primaryAction?.kind, "portal");
  assert.equal(cancelingView.primaryAction?.label, "Manage billing");

  const expired = baseProfile();
  expired.entitlement.status = "canceled";
  expired.entitlement.active = false;
  expired.entitlement.trialAvailable = false;
  expired.billing.hasCustomerPortal = true;

  const expiredView = describeConnectBilling(expired, { formatDate });
  assert.equal(expiredView.label, "Subscription ended");
  assert.equal(expiredView.primaryAction?.kind, "checkout");
  assert.equal(expiredView.secondaryAction?.kind, "portal");
  assert.equal(expiredView.secondaryAction?.label, "Billing history");
});

test("past due emphasizes Update payment method and reflects actual access state", () => {
  const profile = baseProfile();
  profile.entitlement.status = "past_due";
  profile.entitlement.active = false;
  profile.entitlement.billingInterval = "month";
  profile.billing.hasCustomerPortal = true;
  profile.billing.hasManagedSubscription = true;

  const view = describeConnectBilling(profile, { formatDate });
  assert.deepEqual(view.status, { text: "Past due", tone: "danger" });
  assert.match(view.help, /Remote access is paused/);
  assert.equal(view.primaryAction?.kind, "portal");
  assert.equal(view.primaryAction?.label, "Update payment method");
  assert.equal(view.primaryAction?.primary, true);
});

test("Polar-managed trial and expired managed subscription open billing portal instead of checkout", () => {
  const managedTrial = baseProfile();
  managedTrial.entitlement.status = "trial";
  managedTrial.entitlement.active = true;
  managedTrial.entitlement.trialAvailable = false;
  managedTrial.entitlement.polarSubscriptionId = "sub_123";
  managedTrial.entitlement.currentPeriodEnd = Date.UTC(2026, 11, 20);
  managedTrial.billing.hasManagedSubscription = true;
  managedTrial.billing.hasCustomerPortal = true;

  const trialView = describeConnectBilling(managedTrial, { formatDate });
  assert.equal(trialView.primaryAction?.kind, "portal");
  assert.equal(trialView.primaryAction?.label, "Manage billing");

  const elapsedManaged = baseProfile();
  elapsedManaged.entitlement.status = "active";
  elapsedManaged.entitlement.active = false;
  elapsedManaged.entitlement.cancelAtPeriodEnd = true;
  elapsedManaged.entitlement.trialAvailable = false;
  elapsedManaged.entitlement.polarSubscriptionId = "sub_123";
  elapsedManaged.billing.hasManagedSubscription = true;
  elapsedManaged.billing.hasCustomerPortal = true;

  const elapsedView = describeConnectBilling(elapsedManaged, { formatDate });
  assert.equal(elapsedView.status, null);
  assert.equal(elapsedView.primaryAction?.kind, "portal");
  assert.equal(elapsedView.primaryAction?.label, "Manage billing");
});
