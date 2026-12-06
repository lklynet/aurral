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

export function describeConnectBilling(
  profile: Pick<HubAccountProfile, "entitlement" | "billing">,
  options: {
    canConfigureConnect?: boolean;
    formatDate?: (time: number) => string;
  } = {},
): ConnectBillingView {
  const { entitlement, billing } = profile;
  const formatDate = options.formatDate ?? defaultFormatDate;
  const hasCheckout = billing.hasMonthlyPlan || billing.hasYearlyPlan;
  const planName = entitlement.billingInterval === "year" ? "Yearly plan" : "Monthly plan";
  const priceText = entitlement.billingInterval === "year" ? "$50/year" : "$5/month";
  const periodEndText = entitlement.currentPeriodEnd
    ? formatDate(entitlement.currentPeriodEnd)
    : null;
  const historyAction: Extract<BillingAction, { kind: "portal" }> | null = billing.hasCustomerPortal
    ? { kind: "portal", label: "Billing history", primary: false, external: true }
    : null;

  if (entitlement.status === "past_due") {
    return {
      label: planName,
      status: { text: "Past due", tone: "danger" },
      help: `Your payment failed. ${
        entitlement.active ? "Remote access is still on for now. " : "Remote access is paused. "
      }Update your payment method in Polar.`,
      primaryAction: billing.hasCustomerPortal
        ? { kind: "portal", label: "Update payment method", primary: true, external: true }
        : { kind: "hub-link", label: "Open aurral.org", primary: true, external: true },
      secondaryAction: null,
    };
  }

  if (
    entitlement.active &&
    (entitlement.status === "canceled" ||
      (entitlement.status === "active" && entitlement.cancelAtPeriodEnd))
  ) {
    return {
      label: planName,
      status: { text: "Canceling", tone: "warning" },
      help: `${
        periodEndText
          ? `Remote access ends ${periodEndText}. `
          : "Remote access ends at the end of this billing period. "
      }Resume renewal in Polar before then.`,
      primaryAction: billing.hasCustomerPortal
        ? { kind: "portal", label: "Manage billing", primary: false, external: true }
        : { kind: "hub-link", label: "Open aurral.org", primary: false, external: true },
      secondaryAction: null,
    };
  }

  if (entitlement.status === "active" && entitlement.active) {
    if (!billing.hasManagedSubscription && !billing.hasCustomerPortal) {
      return {
        label: "Aurral Connect",
        status: { text: "Active", tone: "ok" },
        help: `Remote access for up to ${entitlement.maxServers} servers.${
          periodEndText ? ` Active through ${periodEndText}.` : ""
        }`,
        primaryAction: null,
        secondaryAction: null,
      };
    }
    return {
      label: planName,
      status: { text: "Active", tone: "ok" },
      help: `${priceText}.${
        periodEndText ? ` Renews ${periodEndText}.` : ""
      } Update your payment method, view invoices, or cancel in Polar.`,
      primaryAction: billing.hasCustomerPortal
        ? { kind: "portal", label: "Manage billing", primary: false, external: true }
        : { kind: "hub-link", label: "Open aurral.org", primary: false, external: true },
      secondaryAction: null,
    };
  }

  if (entitlement.status === "trial" && entitlement.active) {
    if (billing.hasManagedSubscription) {
      return {
        label: "14-day free trial",
        status: { text: "Active", tone: "ok" },
        help: `${
          periodEndText ? `Trial ends ${periodEndText}. ` : ""
        }Manage your subscription, update your payment method, or cancel in Polar.`,
        primaryAction: billing.hasCustomerPortal
          ? { kind: "portal", label: "Manage billing", primary: false, external: true }
          : { kind: "hub-link", label: "Open aurral.org", primary: false, external: true },
        secondaryAction: null,
      };
    }
    return {
      label: "14-day free trial",
      status: { text: "Active", tone: "ok" },
      help: `${
        periodEndText ? `Trial ends ${periodEndText}. ` : ""
      }Subscribe in Polar to keep remote access. $5/month or $50/year.`,
      primaryAction: hasCheckout
        ? { kind: "checkout", label: "Subscribe to Aurral Connect", primary: true, external: true }
        : { kind: "hub-link", label: "Open aurral.org", primary: true, external: true },
      secondaryAction: historyAction,
    };
  }

  if (billing.hasManagedSubscription) {
    return {
      label: entitlement.status === "trial" ? "Trial ended" : "Subscription paused",
      status: null,
      help: "Manage your subscription or update your payment method in Polar to restore remote access.",
      primaryAction: billing.hasCustomerPortal
        ? { kind: "portal", label: "Manage billing", primary: true, external: true }
        : { kind: "hub-link", label: "Open aurral.org", primary: true, external: true },
      secondaryAction: null,
    };
  }

  if (entitlement.trialAvailable) {
    return {
      label: `Remote access for up to ${entitlement.maxServers} servers`,
      status: null,
      help: "$5/month or $50/year. Start a 14-day trial on a server you manage with no card needed.",
      primaryAction: options.canConfigureConnect
        ? { kind: "setup-connect", label: "Set up Connect", primary: true, external: false }
        : hasCheckout
          ? {
              kind: "checkout",
              label: "Subscribe to Aurral Connect",
              primary: true,
              external: true,
            }
          : { kind: "hub-link", label: "Open aurral.org", primary: false, external: true },
      secondaryAction: historyAction,
    };
  }

  return {
    label:
      entitlement.status === "canceled" || entitlement.polarSubscriptionId
        ? "Subscription ended"
        : "Trial ended",
    status: null,
    help: `Remote access for up to ${entitlement.maxServers} servers. $5/month or $50/year.`,
    primaryAction: hasCheckout
      ? { kind: "checkout", label: "Subscribe to Aurral Connect", primary: true, external: true }
      : { kind: "hub-link", label: "Open aurral.org", primary: false, external: true },
    secondaryAction: historyAction,
  };
}
