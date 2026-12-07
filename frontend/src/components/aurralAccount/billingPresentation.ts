import type { HubAccountProfile } from "../../hosted/connectAuth.ts";

export type BillingAction =
  | { kind: "portal"; label: string; primary: boolean; external: true }
  | { kind: "checkout"; label: string; primary: boolean; external: true }
  | { kind: "setup-connect"; label: string; primary: true; external: false }
  | { kind: "hub-link"; label: string; primary: boolean; external: true };

export interface ConnectBillingView {
  label: string;
  status: { text: string; tone: "ok" | "warning" | "danger" } | null;
  help: string;
  primaryAction: BillingAction | null;
  secondaryAction: Extract<BillingAction, { kind: "portal" }> | null;
}

const defaultFormatDate = (time: number) =>
  new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

type BillingProfile = Pick<HubAccountProfile, "entitlement" | "billing">;

interface BillingContext {
  entitlement: BillingProfile["entitlement"];
  billing: BillingProfile["billing"];
  hasCheckout: boolean;
  planName: string;
  priceText: string;
  periodEndText: string | null;
  historyAction: Extract<BillingAction, { kind: "portal" }> | null;
  canConfigureConnect: boolean;
}

const portalOrHubAction = (hasPortal: boolean, label: string, primary: boolean): BillingAction =>
  hasPortal
    ? { kind: "portal", label, primary, external: true }
    : { kind: "hub-link", label: "Open aurral.org", primary, external: true };

const checkoutOrHubAction = (hasCheckout: boolean, fallbackPrimary: boolean): BillingAction =>
  hasCheckout
    ? { kind: "checkout", label: "Subscribe to Aurral Connect", primary: true, external: true }
    : { kind: "hub-link", label: "Open aurral.org", primary: fallbackPrimary, external: true };

function describePastDueBilling(ctx: BillingContext): ConnectBillingView {
  const accessState = ctx.entitlement.active
    ? "Remote access is still on for now. "
    : "Remote access is paused. ";
  return {
    label: ctx.planName,
    status: { text: "Past due", tone: "danger" },
    help: `Your payment failed. ${accessState}Update your payment method in Polar.`,
    primaryAction: portalOrHubAction(ctx.billing.hasCustomerPortal, "Update payment method", true),
    secondaryAction: null,
  };
}

function describeCancelingBilling(ctx: BillingContext): ConnectBillingView {
  const endNote = ctx.periodEndText
    ? `Remote access ends ${ctx.periodEndText}. `
    : "Remote access ends at the end of this billing period. ";
  return {
    label: ctx.planName,
    status: { text: "Canceling", tone: "warning" },
    help: `${endNote}Resume renewal in Polar before then.`,
    primaryAction: portalOrHubAction(ctx.billing.hasCustomerPortal, "Manage billing", false),
    secondaryAction: null,
  };
}

function describeActiveBilling(ctx: BillingContext): ConnectBillingView {
  if (!ctx.billing.hasManagedSubscription && !ctx.billing.hasCustomerPortal) {
    return {
      label: "Aurral Connect",
      status: { text: "Active", tone: "ok" },
      help: `Remote access for up to ${ctx.entitlement.maxServers} servers.${
        ctx.periodEndText ? ` Active through ${ctx.periodEndText}.` : ""
      }`,
      primaryAction: null,
      secondaryAction: null,
    };
  }
  return {
    label: ctx.planName,
    status: { text: "Active", tone: "ok" },
    help: `${ctx.priceText}.${
      ctx.periodEndText ? ` Renews ${ctx.periodEndText}.` : ""
    } Update your payment method, view invoices, or cancel in Polar.`,
    primaryAction: portalOrHubAction(ctx.billing.hasCustomerPortal, "Manage billing", false),
    secondaryAction: null,
  };
}

function describeTrialBilling(ctx: BillingContext): ConnectBillingView {
  const endNote = ctx.periodEndText ? `Trial ends ${ctx.periodEndText}. ` : "";
  if (ctx.billing.hasManagedSubscription) {
    return {
      label: "14-day free trial",
      status: { text: "Active", tone: "ok" },
      help: `${endNote}Manage your subscription, update your payment method, or cancel in Polar.`,
      primaryAction: portalOrHubAction(ctx.billing.hasCustomerPortal, "Manage billing", false),
      secondaryAction: null,
    };
  }
  return {
    label: "14-day free trial",
    status: { text: "Active", tone: "ok" },
    help: `${endNote}Subscribe in Polar to keep remote access. $5/month or $50/year.`,
    primaryAction: checkoutOrHubAction(ctx.hasCheckout, true),
    secondaryAction: ctx.historyAction,
  };
}

function describeInactiveBilling(ctx: BillingContext): ConnectBillingView {
  if (ctx.billing.hasManagedSubscription) {
    return {
      label: ctx.entitlement.status === "trial" ? "Trial ended" : "Subscription paused",
      status: null,
      help: "Manage your subscription or update your payment method in Polar to restore remote access.",
      primaryAction: portalOrHubAction(ctx.billing.hasCustomerPortal, "Manage billing", true),
      secondaryAction: null,
    };
  }
  if (ctx.entitlement.trialAvailable) {
    const primaryAction: BillingAction = ctx.canConfigureConnect
      ? { kind: "setup-connect", label: "Set up Connect", primary: true, external: false }
      : checkoutOrHubAction(ctx.hasCheckout, false);
    return {
      label: `Remote access for up to ${ctx.entitlement.maxServers} servers`,
      status: null,
      help: "$5/month or $50/year. Start a 14-day trial on a server you manage with no card needed.",
      primaryAction,
      secondaryAction: ctx.historyAction,
    };
  }
  const endedLabel =
    ctx.entitlement.status === "canceled" || ctx.entitlement.polarSubscriptionId
      ? "Subscription ended"
      : "Trial ended";
  return {
    label: endedLabel,
    status: null,
    help: `Remote access for up to ${ctx.entitlement.maxServers} servers. $5/month or $50/year.`,
    primaryAction: checkoutOrHubAction(ctx.hasCheckout, false),
    secondaryAction: ctx.historyAction,
  };
}

function isCancelingActive(entitlement: BillingProfile["entitlement"]) {
  if (!entitlement.active) return false;
  return (
    entitlement.status === "canceled" ||
    (entitlement.status === "active" && entitlement.cancelAtPeriodEnd)
  );
}

function buildBillingContext(
  profile: BillingProfile,
  options: { canConfigureConnect?: boolean; formatDate?: (time: number) => string },
): BillingContext {
  const { entitlement, billing } = profile;
  const formatDate = options.formatDate ?? defaultFormatDate;
  const isYearly = entitlement.billingInterval === "year";
  return {
    entitlement,
    billing,
    hasCheckout: billing.hasMonthlyPlan || billing.hasYearlyPlan,
    planName: isYearly ? "Yearly plan" : "Monthly plan",
    priceText: isYearly ? "$50/year" : "$5/month",
    periodEndText: entitlement.currentPeriodEnd ? formatDate(entitlement.currentPeriodEnd) : null,
    historyAction: billing.hasCustomerPortal
      ? { kind: "portal", label: "Billing history", primary: false, external: true }
      : null,
    canConfigureConnect: Boolean(options.canConfigureConnect),
  };
}

export function describeConnectBilling(
  profile: BillingProfile,
  options: {
    canConfigureConnect?: boolean;
    formatDate?: (time: number) => string;
  } = {},
): ConnectBillingView {
  const ctx = buildBillingContext(profile, options);
  const { entitlement } = ctx;
  if (entitlement.status === "past_due") return describePastDueBilling(ctx);
  if (isCancelingActive(entitlement)) return describeCancelingBilling(ctx);
  if (entitlement.status === "active" && entitlement.active) return describeActiveBilling(ctx);
  if (entitlement.status === "trial" && entitlement.active) return describeTrialBilling(ctx);
  return describeInactiveBilling(ctx);
}
