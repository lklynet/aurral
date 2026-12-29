import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import {
  hasManagedPolarSubscription,
  type ConnectBillingSummary,
  type OwnedConnectServer,
} from "./connect.ts";
import type { HandleClaim } from "./handles.ts";
import { formatCode } from "./links.ts";

type Page = HtmlEscapedString | Promise<HtmlEscapedString>;

export const STYLE = `:root{color-scheme:dark;--text:#fff;--muted:#b4b4b4;--field:#151515;--danger:#f87171;--warn:#fbbf24}
*{box-sizing:border-box}
body{margin:0;background:#000;color:var(--text);font:400 14px/1.5 ui-sans-serif,system-ui,-apple-system,blinkmacsystemfont,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
.top{max-width:420px;margin:auto;padding:16px 20px 0;font-size:17px;font-weight:600;letter-spacing:-.01em}
.top a{color:inherit;text-decoration:none;display:inline-flex;align-items:center;gap:10px}
main{max-width:340px;margin:auto;padding:40px 20px;display:grid;gap:14px}
h1{margin:0;font-size:24px;letter-spacing:-.4px}
h2{margin:12px 0 0;font-size:15px}
p{margin:0}
.muted{color:var(--muted);font-size:13px}
.error{color:var(--danger);font-size:13px}
.warn{color:var(--warn);font-size:13px}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;word-break:break-all}
.plans{display:grid;gap:8px}
.sep{display:flex;align-items:center;gap:10px;color:var(--muted);font-size:12px}
.sep::before,.sep::after{content:"";flex:1;height:1px;background:#222}
.button{display:block;width:100%;border:0;border-radius:6px;padding:11px;font:inherit;font-weight:600;line-height:1.2;text-align:center;text-decoration:none;cursor:pointer;background:var(--field);color:var(--text)}
.primary{background:var(--text);color:#000}
.danger{color:var(--danger)}
.link{background:none;padding-left:0;text-align:left;width:auto}
input{width:100%;border:0;border-radius:6px;padding:11px 12px;background:var(--field);color:var(--text);font:inherit;font-size:16px}
form{display:grid;gap:10px;margin:0}
a{color:inherit}
ul{margin:0;padding-left:18px;display:grid;gap:6px}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px}
.row a{text-decoration:none;font-weight:600;flex-shrink:0}
.last-used-wrap{position:relative}
.last-used{position:absolute;top:-8px;right:10px;padding:1px 7px;border-radius:999px;background:#262626;color:#d4d4d4;font-size:11px;font-weight:500;line-height:14px;pointer-events:none}
:focus-visible{outline:2px solid var(--text);outline-offset:3px}`;

const layout = (title: string, body: Page) =>
  html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex, nofollow" />
        <title>${title} · Aurral</title>
        <link rel="icon" href="/favicon.ico" sizes="any" />
        <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
        <link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png" />
        <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />
        <link rel="stylesheet" href="/account/style.css" />
      </head>
      <body>
        <div class="top">
          <a href="/"><img src="/logo.svg" width="27" height="20" alt="" />Aurral</a>
        </div>
        <main>${body}</main>
      </body>
    </html>`;

const LEGAL = html`<p class="muted">
  With email we keep your address for sign-in. From Google, GitHub, or Discord we keep only your
  account ID. <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a>
</p>`;

const codeField = (code: string | null) =>
  code ? html`<input type="hidden" name="code" value="${code}" />` : "";

const nextField = (next: string | null) =>
  next ? html`<input type="hidden" name="next" value="${next}" />` : "";

const querySuffix = (code: string | null, next: string | null) => {
  const params = new URLSearchParams();
  if (code) params.set("code", code);
  if (next) params.set("next", next);
  return params.size ? `?${params}` : "";
};

const signOut = (code: string | null, label = "Sign out", next: string | null = null) =>
  html`<form method="post" action="/account/sign-out">
    ${codeField(code)} ${nextField(next)}
    <button class="button">${label}</button>
  </form>`;

const leave = (code: string | null, next: string | null = null) =>
  html`${signOut(code, "Sign out", next)}
    <a class="button danger link" href="/account/delete">Delete account</a>`;

const shortDate = (time: number) =>
  new Date(time).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

export type SignInError =
  | "sign_in"
  | "magic_link"
  | "email_invalid"
  | "email_busy"
  | "email_failed";

const SIGN_IN_ERRORS: Record<SignInError, string> = {
  sign_in: "Sign-in didn't finish. Try again.",
  magic_link: "That sign-in link expired or was already used. Request a new one.",
  email_invalid: "Enter a valid email address.",
  email_busy: "Too many sign-in emails. Wait a minute and try again.",
  email_failed: "Couldn't send the sign-in email right now. Try again in a moment.",
};

function signInSubtitle(code: string | null, next: string | null) {
  if (next?.startsWith("/sign-in?")) return "Sign in to continue to your Aurral server.";
  if (next) return "Sign in to find your Aurral server.";
  if (code) return "Sign in to link your local account.";
  return "Manage your handle, linked accounts, and Aurral Connect.";
}

function renderEmailSignInForm(
  emailInput: ReturnType<typeof html>,
  code: string | null,
  next: string | null,
  lastUsed: string | null,
) {
  const wrappedInput =
    lastUsed === "email"
      ? html`<div class="last-used-wrap">
          ${emailInput}<span class="last-used">Last used</span>
        </div>`
      : emailInput;
  return html`<form method="post" action="/account/sign-in/email">
    ${codeField(code)} ${nextField(next)} ${wrappedInput}
    <button class="button primary">Continue with email</button>
  </form>`;
}

export const signInPage = (
  providers: { id: string; label: string }[],
  error: SignInError | null,
  code: string | null,
  next: string | null = null,
  emailEnabled = false,
  lastUsed: string | null = null,
) => {
  const emailInput = html`<input
    type="email"
    name="email"
    aria-label="Email address"
    placeholder="you@example.com"
    autocomplete="email"
    autocapitalize="none"
    spellcheck="false"
    maxlength="254"
    required
  />`;
  return layout(
    "Sign in",
    html`<h1>Sign in to aurral.org</h1>
      <p class="muted">${signInSubtitle(code, next)}</p>
      ${error ? html`<p class="error" role="alert">${SIGN_IN_ERRORS[error]}</p>` : ""}
      ${emailEnabled ? renderEmailSignInForm(emailInput, code, next, lastUsed) : ""}
      ${emailEnabled && providers.length ? html`<div class="sep">or</div>` : ""}
      ${providers.map(({ id, label }) =>
        id === lastUsed
          ? html`<a
              class="button last-used-wrap"
              href="/account/sign-in/${id}${querySuffix(code, next)}"
              >Continue with ${label}<span class="last-used">Last used</span></a
            >`
          : html`<a class="button" href="/account/sign-in/${id}${querySuffix(code, next)}"
              >Continue with ${label}</a
            >`,
      )}
      ${LEGAL}`,
  );
};

export const emailSentPage = (
  email: string,
  code: string | null,
  next: string | null = null,
  hostedConnect = false,
) =>
  layout(
    "Check your email",
    html`<h1>Check your email</h1>
      <p class="muted">
        We sent a sign-in link to ${email}. It expires in 15 minutes and can only be used
        once.${
          hostedConnect
            ? " After you finish signing in from the email, return here and select Continue to music.aurral.org."
            : ""
        }
      </p>
      ${
        hostedConnect && next
          ? html`<a class="button primary" href="${next}">Continue to music.aurral.org</a>`
          : html`<a
              class="button"
              href="${next ?? (code ? `/link?code=${encodeURIComponent(code)}` : "/account")}"
              >Use a different method</a
            >`
      }`,
  );

export const emailVerifyPage = (
  token: string,
  code: string | null,
  next: string | null = null,
  hosted = false,
) =>
  layout(
    "Sign in",
    html`<h1>Sign in to aurral.org</h1>
      <p class="muted">Select continue to finish signing in.</p>
      <form method="post" action="/account/sign-in/email/verify">
        <input type="hidden" name="token" value="${token}" />
        ${codeField(code)} ${nextField(next)}
        ${hosted ? html`<input type="hidden" name="hosted" value="1" />` : ""}
        <button class="button primary">Continue</button>
      </form>
      <a
        class="button"
        href="${next ?? (code ? `/link?code=${encodeURIComponent(code)}` : "/account")}"
        >Cancel</a
      >`,
  );

export const emailSignedInPage = () =>
  layout(
    "Signed in",
    html`<h1>You're signed in</h1>
      <p class="muted">Return to your original tab and select Continue to music.aurral.org.</p>
      <a class="button" href="/account">Manage account</a>`,
  );

const HANDLE_ERRORS: Record<Exclude<HandleClaim, "claimed">, string> = {
  invalid: "Use 3 to 20 lowercase letters, numbers, or underscores.",
  reserved: "That handle is reserved.",
  not_allowed: "That handle isn't allowed.",
  taken: "That handle is taken.",
};

export const handlePage = (
  value: string,
  problem: Exclude<HandleClaim, "claimed"> | null,
  code: string | null,
  next: string | null = null,
) =>
  layout(
    "Pick a handle",
    html`<h1>Pick a handle</h1>
      <p class="muted">
        Shown on playlists you publish. 3 to 20 lowercase letters, numbers, or underscores.
      </p>
      <form method="post" action="/account/handle">
        ${codeField(code)} ${nextField(next)}
        <input
          name="handle"
          value="${value}"
          aria-label="Handle"
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
          maxlength="21"
          required
        />
        ${problem ? html`<p class="error" role="alert">${HANDLE_ERRORS[problem]}</p>` : ""}
        <button class="button primary">Continue</button>
      </form>
      ${leave(code, next)}`,
  );

type LinkRow = { id: string; user_name: string; linked_at: number; public_count: number };

export type AccountBillingError = "unconfigured" | "checkout" | "portal";

type BackedUpServer = { instance_id: string; server_name: string; created_at: number };

type AccountConnectView = {
  entitlement: ConnectBillingSummary;
  servers: OwnedConnectServer[];
  backups: BackedUpServer[];
  connectDomain: string;
  hasMonthlyPlan: boolean;
  hasYearlyPlan: boolean;
  portalConfigured: boolean;
  emailPortalUrl: string | null;
  checkoutSuccess: boolean;
  serverDisabled: boolean;
  linked: boolean;
  billingError: AccountBillingError | null;
};

const BILLING_ERRORS: Record<AccountBillingError, string> = {
  unconfigured: "Billing isn't enabled on this hub yet.",
  checkout: "Couldn't start checkout right now. Try again in a moment.",
  portal: "Couldn't open billing right now. Try again in a moment.",
};

const publicPlaylists = (count: number) =>
  count === 1 ? "1 public playlist" : `${count} public playlists`;

function formatBillingInterval(billingInterval: ConnectBillingSummary["billingInterval"]) {
  if (billingInterval === "year") return "Yearly";
  if (billingInterval === "month") return "Monthly";
  return null;
}

function activeConnectStatusBlock(entitlement: ConnectBillingSummary, slots: string) {
  const interval = formatBillingInterval(entitlement.billingInterval);
  const heading = `Active${interval ? ` · ${interval}` : ""}`;
  if (!entitlement.active && entitlement.polarSubscriptionId) {
    if (entitlement.cancelAtPeriodEnd) {
      const ended = entitlement.currentPeriodEnd
        ? `Ended ${shortDate(entitlement.currentPeriodEnd)}`
        : "Ending soon";
      return html`<p>
        Subscription ending<br /><span class="warn">${ended}</span
        ><span class="muted"> · ${slots}</span>
      </p>`;
    }
    return html`<p>${heading}<br /><span class="muted">Renewal pending · ${slots}</span></p>`;
  }
  if (entitlement.active && entitlement.cancelAtPeriodEnd) {
    const ends = entitlement.currentPeriodEnd
      ? `Ends ${shortDate(entitlement.currentPeriodEnd)}`
      : "Cancels at period end";
    return html`<p>
      ${heading}<br /><span class="warn">${ends}</span><span class="muted"> · ${slots}</span>
    </p>`;
  }
  if (entitlement.active) {
    const renews = entitlement.currentPeriodEnd
      ? `Renews ${shortDate(entitlement.currentPeriodEnd)} · `
      : "";
    return html`<p>${heading}<br /><span class="muted">${renews}${slots}</span></p>`;
  }
  return null;
}

const connectStatusBlock = (entitlement: ConnectBillingSummary, serverCount: number) => {
  const slots = `${serverCount} of ${entitlement.maxServers} servers`;
  if (entitlement.status === "active") {
    const activeMarkup = activeConnectStatusBlock(entitlement, slots);
    if (activeMarkup) return activeMarkup;
  }
  if (entitlement.status === "past_due") {
    return html`<p class="warn">Payment past due</p>
      <p class="muted">
        Update your payment method to keep Aurral Connect
        online.${
          entitlement.currentPeriodEnd
            ? ` Access ends ${shortDate(entitlement.currentPeriodEnd)}.`
            : ""
        }
      </p>`;
  }
  if (entitlement.status === "trial" && entitlement.active) {
    return html`<p>
      Free trial<br /><span class="muted"
        >${
          entitlement.currentPeriodEnd ? `Ends ${shortDate(entitlement.currentPeriodEnd)} · ` : ""
        }${slots}</span
      >
    </p>`;
  }
  if (!entitlement.active && !entitlement.trialAvailable) {
    return html`<p class="error">
        ${entitlement.status === "trial" ? "Trial ended" : "Subscription ended"}
      </p>
      <p class="muted">Subscribe to bring your Aurral Connect servers back online.</p>`;
  }
  return html`<p class="muted">
    Gives your server its own address so everyone on it can listen away from home. $5/month or
    $50/year after a 14-day free trial, for up to ${entitlement.maxServers} servers. Start the trial
    in Settings > Aurral Connect on your server, or subscribe here.
  </p>`;
};

function renderCheckoutButtons(hasMonthlyPlan: boolean, hasYearlyPlan: boolean) {
  if (!hasMonthlyPlan && !hasYearlyPlan) return "";
  return html`<div class="plans">
    ${
      hasMonthlyPlan
        ? html`<form method="post" action="/account/connect/checkout">
            <input type="hidden" name="plan" value="monthly" />
            <button class="button primary">Subscribe · $5/month</button>
          </form>`
        : ""
    }
    ${
      hasYearlyPlan
        ? html`<form method="post" action="/account/connect/checkout">
            <input type="hidden" name="plan" value="yearly" />
            <button class="button${hasMonthlyPlan ? "" : " primary"}">
              Subscribe · $50/year (save $10)
            </button>
          </form>`
        : ""
    }
  </div>`;
}

const connectBillingActions = (connect: AccountConnectView) => {
  const { entitlement, hasMonthlyPlan, hasYearlyPlan, portalConfigured, emailPortalUrl } = connect;
  if (hasManagedPolarSubscription(entitlement)) {
    const highlight = entitlement.status === "past_due" || entitlement.cancelAtPeriodEnd;
    if (portalConfigured && entitlement.polarCustomerId) {
      return html`<form method="post" action="/account/connect/portal">
        <button class="button${highlight ? " primary" : ""}">Manage billing</button>
      </form>`;
    }
    if (emailPortalUrl) {
      return html`<a class="button${highlight ? " primary" : ""}" href="${emailPortalUrl}"
        >Manage billing</a
      >`;
    }
    return "";
  }

  const checkoutButtons = renderCheckoutButtons(hasMonthlyPlan, hasYearlyPlan);

  const historyButton =
    portalConfigured && entitlement.polarCustomerId
      ? html`<form method="post" action="/account/connect/portal">
          <button class="button">Billing history</button>
        </form>`
      : "";

  return html`${checkoutButtons}${historyButton}`;
};

export const accountPage = (
  handle: string,
  signedInLabel: string,
  links: LinkRow[],
  connect: AccountConnectView,
) =>
  layout(
    `@${handle}`,
    html`<h1>@${handle}</h1>
      <p class="muted">${signedInLabel}</p>
      ${
        connect.linked
          ? html`<p class="muted" role="status">
              Linked! You can return to your Aurral tab to finish up.
            </p>`
          : ""
      }
      <h2>Aurral Connect</h2>
      ${
        connect.checkoutSuccess
          ? html`<p class="muted" role="status">
              ${
                connect.entitlement.status === "active" && connect.entitlement.active
                  ? "Aurral Connect is active."
                  : "Payment received. Refresh in a moment if your status hasn't updated yet."
              }
            </p>`
          : ""
      }
      ${
        connect.serverDisabled
          ? html`<p class="muted" role="status">
              Aurral Connect is off for this server. Its address stops working within 15 minutes.
            </p>`
          : ""
      }
      ${
        connect.billingError
          ? html`<p class="error" role="alert">${BILLING_ERRORS[connect.billingError]}</p>`
          : ""
      }
      ${connectStatusBlock(connect.entitlement, connect.servers.length)}
      ${connectBillingActions(connect)}
      ${
        connect.servers.length
          ? connect.servers.map(
              (server) =>
                html`<div class="row">
                  <p>
                    ${server.name}<br /><span class="muted mono"
                      >${server.slug}.${connect.connectDomain}</span
                    ><span class="muted"> · ${server.online ? "Online" : "Offline"}</span>
                  </p>
                  <a
                    class="danger"
                    href="/account/connect/servers/${encodeURIComponent(server.instanceId)}/disable"
                    >Turn off</a
                  >
                </div>`,
            )
          : ""
      }
      ${
        connect.backups.length
          ? html`<h2>Backups</h2>
              ${connect.backups.map(
                (server) =>
                  html`<div class="row">
                    <p>
                      ${server.server_name}<br /><span class="muted"
                        >Last backup ${shortDate(server.created_at)}</span
                      >
                    </p>
                    <a
                      class="danger"
                      href="/account/backups/${encodeURIComponent(server.instance_id)}/delete"
                      >Delete</a
                    >
                  </div>`,
              )}`
          : ""
      }
      <h2>Linked local accounts</h2>
      ${
        links.length
          ? links.map(
              (link) =>
                html`<div class="row">
                  <p>
                    ${link.user_name}<br /><span class="muted"
                      >Linked
                      ${shortDate(link.linked_at)}${
                        link.public_count ? ` · ${publicPlaylists(link.public_count)}` : ""
                      }</span
                    >
                  </p>
                  <a class="danger" href="/account/unlink/${link.id}">Unlink</a>
                </div>`,
            )
          : html`<p class="muted">None yet. Link one in Settings > Profile on your server.</p>`
      }
      ${leave(null)}`,
  );

export const disableConnectServerPage = (server: OwnedConnectServer, connectDomain: string) =>
  layout(
    "Turn off Aurral Connect",
    html`<h1>Turn off Aurral Connect for ${server.name}?</h1>
      <p class="muted">
        <span class="mono">${server.slug}.${connectDomain}</span> stops working within 15 minutes.
        Nobody else can claim it for 90 days. Aurral keeps working at home.
      </p>
      <form
        method="post"
        action="/account/connect/servers/${encodeURIComponent(server.instanceId)}/disable"
      >
        <button class="button danger">Turn off</button>
      </form>
      <a class="button" href="/account">Cancel</a>`,
  );

export const deleteBackupsPage = (server: BackedUpServer) =>
  layout(
    "Delete backups",
    html`<h1>Delete every backup of ${server.server_name}?</h1>
      <p class="muted">
        You can't undo this. If nightly backups are still on, the server saves a new one tonight.
      </p>
      <form
        method="post"
        action="/account/backups/${encodeURIComponent(server.instance_id)}/delete"
      >
        <button class="button danger">Delete backups</button>
      </form>
      <a class="button" href="/account">Cancel</a>`,
  );

export const restoreConfirmPage = (handle: string, serverName: string, code: string) =>
  layout(
    "Restore a backup",
    html`<h1>Let ${serverName} restore your backups?</h1>
      <p class="muted">Code ${formatCode(code)}</p>
      <p>
        Only continue if you just started this on your own server and it shows the same code. Your
        backups include saved passwords and API keys.
      </p>
      <form method="post" action="/link/restore">
        ${codeField(code)}
        <button class="button primary">Continue as @${handle}</button>
      </form>
      <a class="button" href="/account">Cancel</a>
      ${signOut(null, `Not @${handle}? Sign out`, `/link/restore?code=${code}`)}`,
  );

export const restoreApprovedPage = () =>
  layout(
    "Restore a backup",
    html`<h1>Go back to Aurral</h1>
      <p class="muted">Choose which backup to restore there.</p>`,
  );

export const unlinkPage = (link: LinkRow) =>
  layout(
    "Unlink",
    html`<h1>Unlink local account ${link.user_name}?</h1>
      <p class="muted">
        That server can no longer publish as
        you.${
          link.public_count ? ` Its ${publicPlaylists(link.public_count)} stop being public.` : ""
        }
        You can link it again anytime.
      </p>
      <p class="warn">
        If you sign in to that server with aurral.org, set a local password there first so you
        aren't locked out.
      </p>
      <form method="post" action="/account/unlink/${link.id}">
        <button class="button danger">Unlink</button>
      </form>
      <a class="button" href="/account">Cancel</a>`,
  );

const LINK_ERRORS = {
  missing: "That code expired or doesn't exist. Start again in Aurral.",
  busy: "Too many tries. Wait a minute and try again.",
};

export const linkCodePage = (problem: keyof typeof LINK_ERRORS | null) =>
  layout(
    "Link your local account",
    html`<h1>Link your local account</h1>
      <p class="muted">Enter the code from Settings > Profile on your Aurral server.</p>
      <form method="get" action="/link">
        <input
          name="code"
          aria-label="Code"
          placeholder="XXXX-XXXX"
          autocomplete="off"
          autocapitalize="characters"
          spellcheck="false"
          maxlength="9"
          required
        />
        ${problem ? html`<p class="error" role="alert">${LINK_ERRORS[problem]}</p>` : ""}
        <button class="button primary">Continue</button>
      </form>
      <a class="button" href="/account">Cancel</a>`,
  );

export const linkConfirmPage = (handle: string, userName: string, code: string) =>
  layout(
    "Link your local account",
    html`<h1>Link local account ${userName} to @${handle}?</h1>
      <p class="muted">Code ${formatCode(code)}</p>
      <ul>
        <li>That server can publish playlists as @${handle}.</li>
        <li>
          It can add friends for you, share what you play with them, and read what they share.
        </li>
        <li>Its admin can do anything this link can.</li>
        <li>Linking gives aurral.org no access to your server.</li>
        <li>
          If you allow it on that server, you can also sign in to it with your aurral.org account as
          @${handle}.
        </li>
      </ul>
      <form method="post" action="/link">
        ${codeField(code)}
        <button class="button primary">Link to @${handle}</button>
      </form>
      <a class="button" href="/account">Cancel</a>
      ${signOut(code, `Not @${handle}? Sign out`)}`,
  );

export const deletePage = (handle: string | null, hasActiveSubscription = false) =>
  layout(
    "Delete account",
    html`<h1>Delete ${handle ? `@${handle}` : "your account"}?</h1>
      <p class="muted">
        This deletes your aurral.org account and backups, and unlinks every server.
        ${handle ? `@${handle} can't be claimed by anyone for 90 days.` : ""}
      </p>
      <p class="warn">
        If you sign in to a server with aurral.org, set a local password there first so you aren't
        locked out.
      </p>
      ${
        hasActiveSubscription
          ? html`<p class="warn">
              Cancel your Aurral Connect subscription in billing first so Polar stops charging you.
            </p>`
          : ""
      }
      <form method="post" action="/account/delete">
        <button class="button danger">Delete account</button>
      </form>
      <a class="button" href="/account">Cancel</a>`,
  );

export const connectAuthorizePage = (
  handle: string,
  clientLabel: string,
  params: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    state: string;
    next: string;
  },
) =>
  layout(
    "Sign in with aurral.org",
    html`<h1>Sign in to ${clientLabel} as @${handle}?</h1>
      <p class="muted">
        This lets ${clientLabel} find your servers with Aurral Connect and sign you in.
      </p>
      <form method="post" action="/connect/authorize">
        <input type="hidden" name="client_id" value="${params.clientId}" />
        <input type="hidden" name="redirect_uri" value="${params.redirectUri}" />
        <input type="hidden" name="code_challenge" value="${params.codeChallenge}" />
        <input type="hidden" name="state" value="${params.state}" />
        <button class="button primary">Continue as @${handle}</button>
      </form>
      <a class="button" href="/account">Cancel</a>
      ${signOut(null, `Not @${handle}? Sign out`, params.next)}`,
  );

export const serverSignInPage = (
  handle: string,
  targetHost: string,
  params: { requestId: string; state: string; next: string },
) =>
  layout(
    "Sign in with aurral.org",
    html`<h1>Sign in to ${targetHost} as @${handle}?</h1>
      <p class="muted">
        Only continue if you started this sign-in on <span class="mono">${targetHost}</span>.
      </p>
      <form method="post" action="/sign-in">
        <input type="hidden" name="request" value="${params.requestId}" />
        <input type="hidden" name="state" value="${params.state}" />
        <button class="button primary">Continue as @${handle}</button>
      </form>
      <a class="button" href="/account">Cancel</a>
      ${signOut(null, `Not @${handle}? Sign out`, params.next)}`,
  );

export const connectErrorPage = (message: string) =>
  layout(
    "Sign in error",
    html`<h1>Couldn't finish sign-in</h1>
      <p class="muted">${message}</p>
      <a class="button" href="/account">Back to account</a>`,
  );

const safeJsonForScript = (value: unknown) =>
  JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");

export const popupApprovePage = (targetOrigin: string, handle: string | null, tx: string) => {
  const host = new URL(targetOrigin).host;
  return layout(
    `Continue to ${host}`,
    html`<h1>Continue to ${host}?</h1>
      <p class="muted">
        ${
          handle
            ? html`Sign in to <strong>${host}</strong> with your Aurral account
                <strong>@${handle}</strong>.`
            : html`Sign in to <strong>${host}</strong> with your Aurral account.`
        }
      </p>
      <form method="post" action="/account/popup-complete">
        <input type="hidden" name="tx" value="${tx}" />
        <button class="button primary" type="submit" name="action" value="approve">
          ${handle ? `Continue as @${handle}` : "Continue"}
        </button>
        <button class="button" type="submit" name="action" value="cancel">Cancel</button>
      </form>`,
  );
};

export const popupCompletePage = (
  targetOrigin: string,
  payload:
    | { ok: true; code: string; state: string; provider?: string }
    | { ok: false; error: string; state: string },
  nonce: string,
) =>
  layout(
    payload.ok ? "Signed in" : "Sign in error",
    html`<h1>${payload.ok ? "Signed in to Aurral" : "Couldn't finish sign-in"}</h1>
      <p class="muted">
        ${
          payload.ok
            ? "Returning to Aurral. You can close this window if it doesn't close on its own."
            : "Sign-in didn't finish. You can close this window and try again."
        }
      </p>
      <script nonce="${nonce}">
        (function () {
          var target = ${raw(safeJsonForScript(targetOrigin))};
          var message = ${raw(safeJsonForScript({ type: "aurral-connect-auth", ...payload }))};
          try {
            if (window.opener && !window.opener.closed) {
              window.opener.postMessage(message, target);
            }
          } catch {}
          window.close();
        })();
      </script>`,
  );
