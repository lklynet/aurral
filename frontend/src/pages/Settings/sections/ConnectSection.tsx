import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { CONNECT_SLUG_PATTERN } from "../../../../../lib/connectTokens.ts";
import { ConfirmModal } from "../../../components/ConfirmModal";
import { DotLoader } from "../../../components/DotLoader";
import { ExternalLink } from "../../../components/icons";
import { useHubLink } from "../../../components/PlayerFriends";
import { useAuth } from "../../../contexts/AuthContext";
import { useAurralAccount } from "../../../contexts/AurralAccountContext";
import { useToast } from "../../../contexts/ToastContext";
import { SettingsLink } from "../../../navigation/settingsRoute";
import { queryKeys } from "../../../queryClient.ts";
import { connectAccountQueryOptions, connectStatusQueryOptions } from "../../../queryOptions.ts";
import { connectClient } from "../../../utils/api/clients/connect.ts";
import { readApiError } from "../../../utils/api/errors.ts";
import { onThisComputer } from "../../../utils/desktop.ts";
import { HOSTED } from "../../../utils/server.ts";
import { AddressRow } from "../components/AddressRow";
import { useMyIdentities } from "../components/ConnectedAccountsSection";
import { HubLinkStartRow } from "../components/HubLinkGroup";
import { SettingsCommitInput, SettingsInput } from "../components/SettingsField";
import { OwnShareOriginGroup } from "./OwnShareOriginGroup";
import {
  SettingsActions,
  SettingsGroup,
  SettingsNote,
  SettingsPage,
  SettingsRow,
} from "../SettingsLayout";

type ConnectStatus = InferResponseType<typeof connectClient.$get, 200>;

const STATUS_POLL_MS = 3000;
const CONNECT_DOCS = "https://docs.aurral.org/using/connect/";
const SLUG_HELP = "3 to 32 lowercase letters, numbers, or hyphens.";
const RETRYING_STATES = new Set<ConnectStatus["state"]>([
  "connecting",
  "error",
  "subscription_required",
]);
const SLUG_ERROR_CODES = new Set([
  "slug_invalid",
  "slug_reserved",
  "slug_not_allowed",
  "slug_taken",
]);

const normalizeSlugInput = (value: string) => value.trim().toLowerCase();

const hostOfUrl = (url: string | null, slug: string | null, domain: string) => {
  if (url) {
    try {
      return new URL(url).host;
    } catch {}
  }
  return slug ? `${slug}.${domain}` : domain;
};

function connectErrorInfo(error: unknown) {
  const failure = readApiError(error);
  const code = failure.error;
  const message = failure.message || failure.text || "Couldn't reach aurral.org. Try again.";
  return { code, message, isSlugError: Boolean(code && SLUG_ERROR_CODES.has(code)) };
}

function LinkedBillingHelp({ handle, hubOrigin }: { handle: string | null; hubOrigin: string }) {
  const { openManageAccount } = useAurralAccount();
  if (!handle) {
    return (
      <button
        type="button"
        className="settings-link"
        onClick={() => openManageAccount({ focus: "connect", hubOrigin })}
      >
        View Connect subscription
      </button>
    );
  }
  return (
    <>
      Linked as @{handle}
      {"\u00A0·\u00A0"}
      <button
        type="button"
        className="settings-link"
        onClick={() => openManageAccount({ focus: "connect", hubOrigin })}
      >
        View Connect subscription
      </button>
    </>
  );
}

function SetupIntro() {
  return (
    <>
      Play your music on your phone, anywhere, with no router setup. Everyone on this server can use
      its address, like https://home.aurral.dev. Nightly backups are included. You don&apos;t need
      it at home.{" "}
      <a href={CONNECT_DOCS} target="_blank" rel="noopener noreferrer" className="settings-link">
        How it works
      </a>
    </>
  );
}

function useConnectAccount(userId: number | undefined, polling = false) {
  return useQuery({
    ...connectAccountQueryOptions(userId),
    enabled: userId != null,
    refetchOnWindowFocus: "always",
    refetchInterval: polling ? 3000 : false,
  });
}

function buildSetupConnectCtaNote({
  handle,
  alreadySubscribed,
  maxServers,
  serverCount,
  mustSubscribe,
  awaitingCheckout,
}: {
  handle: string;
  alreadySubscribed: boolean;
  maxServers: number | null;
  serverCount: number;
  mustSubscribe: boolean;
  awaitingCheckout: boolean;
}) {
  if (alreadySubscribed) {
    const usage =
      maxServers !== null ? `\u00A0·\u00A0${serverCount} of ${maxServers} servers used` : "";
    return `Linked as @${handle}${usage}`;
  }
  const linkedAs = `Linked as @${handle}.`;
  if (mustSubscribe) {
    if (awaitingCheckout) {
      return "Waiting for your subscription in Polar. Come back here once checkout finishes.";
    }
    return `$5/month or $50/year in Polar. Come back here once you've subscribed. ${linkedAs}`;
  }
  return `No card needed. Then $5/month or $50/year to keep it. ${linkedAs}`;
}

function setupSubmitLabel(
  enablePending: boolean,
  loadingAccount: boolean,
  alreadySubscribed: boolean,
) {
  if (enablePending) return "Turning on…";
  if (loadingAccount) return "Checking account…";
  return alreadySubscribed ? "Turn on Aurral Connect" : "Start 14-day free trial";
}

function SetupConnectFields({
  formId,
  showFields,
  name,
  effectiveSlug,
  normalizedSlug,
  connectDomain,
  slugError,
  onNameChange,
  onSlugChange,
  onCustomize,
}: {
  formId: string;
  showFields: boolean;
  name: string;
  effectiveSlug: string;
  normalizedSlug: string;
  connectDomain: string;
  slugError: string | null;
  onNameChange: (value: string) => void;
  onSlugChange: (value: string) => void;
  onCustomize: () => void;
}) {
  if (!showFields) {
    return (
      <SettingsRow
        label={name.trim() || "This computer"}
        help={`https://${normalizedSlug}.${connectDomain}`}
      >
        <button type="button" className="btn btn-secondary btn-sm" onClick={onCustomize}>
          Customize
        </button>
      </SettingsRow>
    );
  }
  return (
    <>
      <SettingsRow
        label="Server name"
        htmlFor={`${formId}-name`}
        help="Shown when you pick a server on music.aurral.org and Aurral Desktop."
      >
        <SettingsInput
          id={`${formId}-name`}
          type="text"
          maxLength={64}
          autoComplete="off"
          value={name}
          onChange={(event) => onNameChange(event.target.value)}
        />
      </SettingsRow>
      <SettingsRow
        label="Address"
        htmlFor={`${formId}-slug`}
        help={
          slugError ??
          (normalizedSlug
            ? `Your server will be at https://${normalizedSlug}.${connectDomain}.`
            : SLUG_HELP)
        }
        tone={slugError ? "error" : "default"}
      >
        <SettingsInput
          id={`${formId}-slug`}
          type="text"
          maxLength={32}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          suffix={`.${connectDomain}`}
          value={effectiveSlug}
          onChange={(event) => onSlugChange(event.target.value)}
        />
      </SettingsRow>
    </>
  );
}

function SetupConnectActions({
  mustSubscribe,
  openingCheckout,
  enablePending,
  loadingAccount,
  alreadySubscribed,
  canSubmit,
  ctaNote,
  awaitingCheckout,
  onSubscribe,
  onCancelWait,
}: {
  mustSubscribe: boolean;
  openingCheckout: boolean;
  enablePending: boolean;
  loadingAccount: boolean;
  alreadySubscribed: boolean;
  canSubmit: boolean;
  ctaNote: string;
  awaitingCheckout: boolean;
  onSubscribe: () => void;
  onCancelWait: () => void;
}) {
  return (
    <SettingsActions>
      {mustSubscribe ? (
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={openingCheckout}
          onClick={onSubscribe}
        >
          {openingCheckout ? <DotLoader size="xs" label={null} /> : null}
          Subscribe to Aurral Connect
          <ExternalLink aria-hidden="true" />
        </button>
      ) : (
        <button type="submit" className="btn btn-primary btn-sm" disabled={!canSubmit}>
          {enablePending || loadingAccount ? <DotLoader size="xs" label={null} /> : null}
          {setupSubmitLabel(enablePending, loadingAccount, alreadySubscribed)}
        </button>
      )}
      <span className="settings-group__note">
        {ctaNote}
        {awaitingCheckout && !enablePending && !alreadySubscribed ? (
          <>
            {" "}
            <button type="button" className="settings-link" onClick={onCancelWait}>
              Cancel
            </button>
          </>
        ) : null}
      </span>
    </SettingsActions>
  );
}

function deriveSetupConnectAccountState(
  accountQuery: ReturnType<typeof useConnectAccount>,
  name: string,
  normalizedSlug: string,
  enablePending: boolean,
  customizing: boolean,
  slugError: string | null,
) {
  const loadingAccount = accountQuery.isPending;
  const account = accountQuery.data?.account;
  const accountUnavailable = !loadingAccount && !account;
  const entitlement = account?.entitlement ?? null;
  const alreadySubscribed = entitlement?.active === true;
  const trialAvailable = entitlement ? entitlement.trialAvailable : true;
  const slugValid = CONNECT_SLUG_PATTERN.test(normalizedSlug);
  const canSubmit = [
    !loadingAccount,
    !accountUnavailable,
    name.trim().length > 0,
    slugValid,
    !enablePending,
  ].every(Boolean);
  const mustSubscribe = [
    !loadingAccount,
    !accountUnavailable,
    !alreadySubscribed,
    !trialAvailable,
  ].every(Boolean);
  return {
    loadingAccount,
    accountUnavailable,
    entitlement,
    serverCount: account?.serverCount ?? 0,
    alreadySubscribed,
    trialAvailable,
    slugValid,
    canSubmit,
    mustSubscribe,
    showFields: [customizing, Boolean(slugError), !slugValid].some(Boolean),
  };
}

function SetupConnect({
  status,
  handle,
  userId,
  onEnabled,
}: {
  status: ConnectStatus;
  handle: string;
  userId: number | undefined;
  onEnabled: (next: ConnectStatus) => void;
}) {
  const formId = useId();
  const { openConnectCheckout, openManageAccount } = useAurralAccount();
  const { showSuccess } = useToast();
  const [name, setName] = useState(
    () => status.name || (onThisComputer ? "This computer" : "Home Server"),
  );
  const [slug, setSlug] = useState(() => status.slug || handle.replace(/_/g, "-"));
  const [slugEdited, setSlugEdited] = useState(false);
  const [customizing, setCustomizing] = useState(false);
  const [awaitingCheckout, setAwaitingCheckout] = useState(false);
  const [openingCheckout, setOpeningCheckout] = useState(false);
  const [slugError, setSlugError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const autoStartedRef = useRef(false);

  const accountQuery = useConnectAccount(userId, awaitingCheckout);
  const { refetch: refetchAccount } = accountQuery;
  const suggestedSlug = accountQuery.data?.account?.suggestedSlug ?? null;
  const effectiveSlug = !slugEdited && !status.slug && suggestedSlug ? suggestedSlug : slug;

  const enable = useMutation({
    mutationFn: (payload: { name: string; slug: string; startTrial: boolean }) =>
      parseResponse(connectClient.enable.$post({ json: payload })),
    onSuccess: (next) => {
      setSlugError(null);
      setFormError(null);
      setAwaitingCheckout(false);
      onEnabled(next);
      showSuccess("Aurral Connect is on");
    },
    onError: (error) => {
      setAwaitingCheckout(false);
      const info = connectErrorInfo(error);
      if (info.isSlugError) {
        setCustomizing(true);
        setSlugError(info.message);
        setFormError(null);
      } else {
        setFormError(info.message);
      }
    },
  });

  const normalizedSlug = normalizeSlugInput(effectiveSlug);
  const derived = deriveSetupConnectAccountState(
    accountQuery,
    name,
    normalizedSlug,
    enable.isPending,
    customizing,
    slugError,
  );

  useEffect(() => {
    if (!awaitingCheckout) return undefined;
    const onFocus = () => {
      void refetchAccount();
    };
    const deadline = window.setTimeout(() => setAwaitingCheckout(false), 5 * 60_000);
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearTimeout(deadline);
      window.removeEventListener("focus", onFocus);
    };
  }, [awaitingCheckout, refetchAccount]);

  useEffect(() => {
    if (
      !awaitingCheckout ||
      !derived.alreadySubscribed ||
      autoStartedRef.current ||
      !derived.canSubmit
    ) {
      return;
    }
    autoStartedRef.current = true;
    setAwaitingCheckout(false);
    enable.mutate({
      name: name.trim(),
      slug: normalizedSlug,
      startTrial: false,
    });
  }, [
    derived.alreadySubscribed,
    awaitingCheckout,
    derived.canSubmit,
    enable,
    name,
    normalizedSlug,
  ]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!derived.slugValid) {
      setCustomizing(true);
      setSlugError(`Use ${SLUG_HELP}`);
      return;
    }
    setSlugError(null);
    setFormError(null);
    enable.mutate({
      name: name.trim(),
      slug: normalizedSlug,
      startTrial: !derived.alreadySubscribed && derived.trialAvailable,
    });
  };

  const ctaNote = buildSetupConnectCtaNote({
    handle,
    alreadySubscribed: derived.alreadySubscribed,
    maxServers: derived.entitlement ? derived.entitlement.maxServers : null,
    serverCount: derived.serverCount,
    mustSubscribe: derived.mustSubscribe,
    awaitingCheckout,
  });

  return (
    <SettingsGroup title="Listen away from home" note={<SetupIntro />}>
      <form onSubmit={handleSubmit}>
        <SetupConnectFields
          formId={formId}
          showFields={derived.showFields}
          name={name}
          effectiveSlug={effectiveSlug}
          normalizedSlug={normalizedSlug}
          connectDomain={status.connectDomain}
          slugError={slugError}
          onNameChange={setName}
          onSlugChange={(value) => {
            setSlugEdited(true);
            setSlug(value);
            if (slugError) setSlugError(null);
          }}
          onCustomize={() => {
            setSlug(effectiveSlug);
            setCustomizing(true);
          }}
        />
        {derived.accountUnavailable ? (
          <SettingsNote tone="error">
            Couldn&apos;t reach aurral.org to check your account.{" "}
            <button type="button" className="settings-link" onClick={() => void refetchAccount()}>
              Try again
            </button>
          </SettingsNote>
        ) : null}
        {formError ? (
          <SettingsNote tone="error">
            {formError}{" "}
            <button
              type="button"
              className="settings-link"
              onClick={() => openManageAccount({ focus: "connect", hubOrigin: status.hubOrigin })}
            >
              View Connect subscription
            </button>
          </SettingsNote>
        ) : null}
        <SetupConnectActions
          mustSubscribe={derived.mustSubscribe}
          openingCheckout={openingCheckout}
          enablePending={enable.isPending}
          loadingAccount={derived.loadingAccount}
          alreadySubscribed={derived.alreadySubscribed}
          canSubmit={derived.canSubmit}
          ctaNote={ctaNote}
          awaitingCheckout={awaitingCheckout}
          onSubscribe={() => {
            autoStartedRef.current = false;
            setOpeningCheckout(true);
            void openConnectCheckout({
              hubOrigin: status.hubOrigin,
              expectedHandle: handle,
            }).then((opened) => {
              setOpeningCheckout(false);
              if (opened) setAwaitingCheckout(true);
            });
          }}
          onCancelWait={() => setAwaitingCheckout(false)}
        />
      </form>
    </SettingsGroup>
  );
}

function ActiveConnectStatusRow({
  status,
  handle,
  appHost,
  reconnecting,
  onManageSubscription,
  onReconnect,
}: {
  status: ConnectStatus;
  handle: string | null;
  appHost: string;
  reconnecting: boolean;
  onManageSubscription: () => void;
  onReconnect: () => void;
}) {
  const billingHelp = <LinkedBillingHelp handle={handle} hubOrigin={status.hubOrigin} />;
  if (status.state === "online") {
    return (
      <SettingsRow label="Online" help={billingHelp}>
        {!HOSTED ? (
          <a
            href={`${status.appOrigin}/#${status.connectUrl}`}
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-secondary btn-sm"
          >
            Open {appHost}
            <ExternalLink aria-hidden="true" />
          </a>
        ) : null}
      </SettingsRow>
    );
  }
  if (status.state === "connecting") {
    return (
      <SettingsRow
        label={
          <>
            <DotLoader size="xs" label={null} /> Connecting…
          </>
        }
        help={billingHelp}
      />
    );
  }
  if (status.state === "subscription_required") {
    return (
      <SettingsRow label="Subscription needed" help={handle ? `Linked as @${handle}` : undefined}>
        <button type="button" className="btn btn-primary btn-sm" onClick={onManageSubscription}>
          View Connect subscription
        </button>
      </SettingsRow>
    );
  }
  if (status.state === "replaced") {
    return (
      <SettingsRow label="Disconnected" help={billingHelp}>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={reconnecting}
          onClick={onReconnect}
        >
          {reconnecting ? <DotLoader size="xs" label={null} /> : null}
          Use this copy
        </button>
      </SettingsRow>
    );
  }
  return <SettingsRow label="Offline" help={billingHelp} />;
}

function ActiveConnectSubsonicRow({
  needsPassword,
  username,
}: {
  needsPassword: boolean;
  username?: string;
}) {
  if (needsPassword) {
    return (
      <SettingsRow
        label="Subsonic apps"
        help={
          username
            ? `Set a local password to connect Subsonic apps like Amperfy, Symfonium, or Feishin (username: ${username}).`
            : "Set a local password to connect Subsonic apps like Amperfy, Symfonium, or Feishin."
        }
      >
        <SettingsLink to="profile/password" className="btn btn-primary btn-sm">
          Set password
        </SettingsLink>
      </SettingsRow>
    );
  }
  if (username) {
    return (
      <AddressRow
        label="Subsonic apps"
        address={username}
        copyLabel="Copy username"
        help="Use the Connect address above with this username and your password, not an API key."
      />
    );
  }
  return (
    <SettingsRow
      label="Subsonic apps"
      help="Use this address with your username and password, not an API key."
    />
  );
}

function ActiveConnectConnectionGroup({
  status,
  handle,
  currentHost,
  appHost,
  reconnecting,
  onManageSubscription,
  onReconnect,
}: {
  status: ConnectStatus;
  handle: string | null;
  currentHost: string;
  appHost: string;
  reconnecting: boolean;
  onManageSubscription: () => void;
  onReconnect: () => void;
}) {
  return (
    <SettingsGroup title="Connection">
      {status.state === "subscription_required" ? (
        <SettingsNote tone="warning">
          Renew on aurral.org to bring {currentHost} back online. Aurral keeps trying.
        </SettingsNote>
      ) : null}
      {status.state === "replaced" ? (
        <SettingsNote tone="warning">
          Another copy of this server is using {currentHost}, probably one restored from a backup.
        </SettingsNote>
      ) : null}
      {status.state === "error" ? (
        <SettingsNote tone="error">
          {status.lastError || "Couldn't reach aurral.org."} Aurral keeps trying.
        </SettingsNote>
      ) : null}

      <ActiveConnectStatusRow
        status={status}
        handle={handle}
        appHost={appHost}
        reconnecting={reconnecting}
        onManageSubscription={onManageSubscription}
        onReconnect={onReconnect}
      />

      {status.connectUrl ? (
        <AddressRow label="Connect address" address={status.connectUrl} />
      ) : null}
    </SettingsGroup>
  );
}

function ActiveConnectWhereToUse({
  status,
  appHost,
  needsPassword,
  username,
}: {
  status: ConnectStatus;
  appHost: string;
  needsPassword: boolean;
  username?: string;
}) {
  if (status.state !== "online") return null;
  return (
    <SettingsGroup title="Where to use it">
      <SettingsRow
        label="In a browser or Aurral Desktop"
        help={
          status.allowHubSignIn
            ? `Open ${appHost} or Aurral Desktop and sign in with Aurral, or enter this address.`
            : `Open ${appHost} or Aurral Desktop and enter this address.`
        }
      />
      <ActiveConnectSubsonicRow needsPassword={needsPassword} username={username} />
      <SettingsRow
        label="People on this server"
        help="Send them this address. They sign in with their username and password, or with a linked Aurral account, at no extra cost."
      />
    </SettingsGroup>
  );
}

function ConnectUnavailableNotice({ enabled }: { enabled: boolean }) {
  if (enabled) {
    return (
      <SettingsGroup title="Connection">
        <SettingsRow
          label="Offline"
          help="Aurral accounts are off in Users, so Aurral Connect is offline."
        >
          <SettingsLink to="users" className="btn btn-secondary btn-sm">
            Open Users
          </SettingsLink>
        </SettingsRow>
      </SettingsGroup>
    );
  }
  return (
    <SettingsGroup>
      <SettingsNote>
        Aurral accounts are off on this server.{" "}
        <SettingsLink to="users" className="settings-link">
          Turn them on in Users
        </SettingsLink>
        .
      </SettingsNote>
    </SettingsGroup>
  );
}

function ActiveConnectDetailsGroup({
  formId,
  status,
  displayedSlug,
  slugError,
  isEditingSlug,
  normalizedDraft,
  updating,
  onCommitName,
  onSlugChange,
  onCommitSlug,
  onCancelSlug,
  onEnableHubSignIn,
}: {
  formId: string;
  status: ConnectStatus;
  displayedSlug: string;
  slugError: string | null;
  isEditingSlug: boolean;
  normalizedDraft: string;
  updating: boolean;
  onCommitName: (name: string) => void;
  onSlugChange: (value: string) => void;
  onCommitSlug: () => void;
  onCancelSlug: () => void;
  onEnableHubSignIn: () => void;
}) {
  return (
    <SettingsGroup title="Server details">
      <SettingsRow
        label="Server name"
        htmlFor={`${formId}-name`}
        help="Shown when you pick a server on music.aurral.org."
      >
        <SettingsCommitInput
          id={`${formId}-name`}
          type="text"
          maxLength={64}
          autoComplete="off"
          value={status.name ?? ""}
          disabled={updating}
          onCommit={onCommitName}
        />
      </SettingsRow>
      <SettingsRow
        label="Address"
        htmlFor={`${formId}-slug`}
        help={
          slugError ??
          (isEditingSlug && normalizedDraft
            ? `Your server will be at https://${normalizedDraft}.${status.connectDomain}.`
            : "Changing it breaks the old address in apps and listen links.")
        }
        tone={slugError ? "error" : "default"}
      >
        <SettingsInput
          id={`${formId}-slug`}
          type="text"
          maxLength={32}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          suffix={`.${status.connectDomain}`}
          value={displayedSlug}
          disabled={updating}
          onChange={(event) => onSlugChange(event.target.value)}
          onBlur={onCommitSlug}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              onCommitSlug();
            } else if (event.key === "Escape") {
              onCancelSlug();
            }
          }}
        />
      </SettingsRow>
      {!status.allowHubSignIn ? (
        <SettingsRow
          label="Sign in with Aurral"
          help="Off from an earlier setting. Allow linked Aurral accounts to sign in on music.aurral.org and Aurral Desktop."
        >
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={updating}
            onClick={onEnableHubSignIn}
          >
            Enable
          </button>
        </SettingsRow>
      ) : null}
    </SettingsGroup>
  );
}

function ActiveConnect({
  status,
  handle,
  userId,
  onUpdated,
}: {
  status: ConnectStatus;
  handle: string | null;
  userId: number | undefined;
  onUpdated: (next: ConnectStatus) => void;
}) {
  const formId = useId();
  const { openManageAccount } = useAurralAccount();
  const { user } = useAuth();
  const identities = useMyIdentities();
  const accountQuery = useConnectAccount(userId);
  const hasLocalPassword = identities.data?.hasLocalPassword !== false;
  const planStatus = accountQuery.data?.account?.entitlement.status;
  const paidPlan = planStatus === "active" || planStatus === "past_due";
  const { showSuccess, showError } = useToast();
  const [slugDraft, setSlugDraft] = useState<string | null>(null);
  const [pendingSlug, setPendingSlug] = useState<string | null>(null);
  const [slugError, setSlugError] = useState<string | null>(null);
  const [confirmTurnOff, setConfirmTurnOff] = useState(false);

  const update = useMutation({
    mutationFn: (payload: { name?: string; slug?: string; allowHubSignIn?: boolean }) =>
      parseResponse(connectClient.$patch({ json: payload })),
    onSuccess: (next, variables) => {
      onUpdated(next);
      if (variables.slug !== undefined) {
        setPendingSlug(null);
        setSlugDraft(null);
        setSlugError(null);
        showSuccess("Address changed");
      } else if (variables.name !== undefined) {
        showSuccess("Server name saved");
      }
    },
    onError: (error, variables) => {
      const info = connectErrorInfo(error);
      if (variables.slug !== undefined) {
        setPendingSlug(null);
        setSlugError(info.message);
      } else {
        showError(info.message);
      }
    },
  });

  const reconnect = useMutation({
    mutationFn: () => parseResponse(connectClient.reconnect.$post()),
    onSuccess: (next) => {
      onUpdated(next);
      showSuccess("Reconnecting…");
    },
    onError: (error) => showError(connectErrorInfo(error).message),
  });

  const disable = useMutation({
    mutationFn: () => parseResponse(connectClient.disable.$post({ query: {} })),
    onSuccess: (next) => {
      setConfirmTurnOff(false);
      onUpdated(next);
      showSuccess("Aurral Connect is off");
    },
    onError: (error) => showError(connectErrorInfo(error).message),
  });

  const currentSlug = status.slug ?? "";
  const currentHost = hostOfUrl(status.connectUrl, status.slug, status.connectDomain);
  const displayedSlug = slugDraft ?? currentSlug;
  const normalizedDraft = normalizeSlugInput(displayedSlug);
  const isEditingSlug = slugDraft !== null && normalizedDraft !== currentSlug;

  const commitSlugDraft = () => {
    if (slugDraft === null) return;
    const candidate = normalizeSlugInput(slugDraft);
    if (!candidate || candidate === currentSlug) {
      setSlugDraft(null);
      setSlugError(null);
      return;
    }
    if (!CONNECT_SLUG_PATTERN.test(candidate)) {
      setSlugError(`Use ${SLUG_HELP}`);
      return;
    }
    setSlugError(null);
    setPendingSlug(candidate);
  };

  const appHost = new URL(status.appOrigin).host;
  const turnOffWarning = `${currentHost} stops working. Nobody else can claim it for 90 days. Aurral keeps working at home.`;

  return (
    <>
      <ActiveConnectConnectionGroup
        status={status}
        handle={handle}
        currentHost={currentHost}
        appHost={appHost}
        reconnecting={reconnect.isPending}
        onManageSubscription={() =>
          openManageAccount({ focus: "connect", hubOrigin: status.hubOrigin })
        }
        onReconnect={() => reconnect.mutate()}
      />

      <ActiveConnectWhereToUse
        status={status}
        appHost={appHost}
        needsPassword={!identities.isPending && !hasLocalPassword}
        username={user?.username}
      />

      <ActiveConnectDetailsGroup
        formId={formId}
        status={status}
        displayedSlug={displayedSlug}
        slugError={slugError}
        isEditingSlug={isEditingSlug}
        normalizedDraft={normalizedDraft}
        updating={update.isPending}
        onCommitName={(nextName) => {
          const trimmed = nextName.trim();
          if (trimmed && trimmed !== status.name) update.mutate({ name: trimmed });
        }}
        onSlugChange={(value) => {
          setSlugDraft(value);
          if (slugError) setSlugError(null);
        }}
        onCommitSlug={commitSlugDraft}
        onCancelSlug={() => {
          setSlugDraft(null);
          setSlugError(null);
        }}
        onEnableHubSignIn={() => update.mutate({ allowHubSignIn: true })}
      />

      <SettingsGroup>
        <SettingsRow label="Turn off Aurral Connect" help={turnOffWarning}>
          <button
            type="button"
            className="btn btn-danger btn-sm"
            onClick={() => setConfirmTurnOff(true)}
          >
            Turn off
          </button>
        </SettingsRow>
      </SettingsGroup>

      <ConfirmModal
        open={pendingSlug !== null}
        title="Change address?"
        body={`Move to ${pendingSlug ?? ""}.${status.connectDomain}? Apps and listen links using ${currentHost} stop working. Nobody else can claim ${currentHost} for 90 days.`}
        confirmLabel="Change address"
        busyLabel="Changing…"
        busy={update.isPending}
        onCancel={() => {
          setPendingSlug(null);
          setSlugDraft(null);
          setSlugError(null);
        }}
        onConfirm={() => {
          if (pendingSlug) update.mutate({ slug: pendingSlug });
        }}
      />

      <ConfirmModal
        open={confirmTurnOff}
        title="Turn off Aurral Connect?"
        body={
          paidPlan
            ? `${turnOffWarning} Your plan keeps running until you cancel it on aurral.org.`
            : turnOffWarning
        }
        confirmLabel="Turn off"
        busyLabel="Turning off…"
        tone="danger"
        busy={disable.isPending}
        onCancel={() => setConfirmTurnOff(false)}
        onConfirm={() => disable.mutate()}
      />
    </>
  );
}

function ConnectSectionContent({
  statusQuery,
  hubLink,
  userId,
  onSetStatus,
}: {
  statusQuery: {
    isPending: boolean;
    isError: boolean;
    data: ConnectStatus | undefined;
    refetch: () => unknown;
  };
  hubLink: ReturnType<typeof useHubLink>;
  userId: number | undefined;
  onSetStatus: (next: ConnectStatus) => void;
}) {
  if (statusQuery.isPending) {
    return (
      <SettingsGroup>
        <p className="settings-loading">
          <DotLoader size="sm" label={null} /> Loading Aurral Connect…
        </p>
      </SettingsGroup>
    );
  }
  const status = statusQuery.data;
  if (statusQuery.isError || !status) {
    return (
      <SettingsGroup>
        <SettingsNote tone="error">
          Couldn&apos;t load Aurral Connect.{" "}
          <button type="button" className="settings-link" onClick={() => statusQuery.refetch()}>
            Try again
          </button>
        </SettingsNote>
      </SettingsGroup>
    );
  }
  if (!status.available) {
    return <ConnectUnavailableNotice enabled={status.enabled} />;
  }
  const linkedHandle = hubLink.data?.state === "linked" ? hubLink.data.handle : null;
  if (status.enabled) {
    return (
      <ActiveConnect
        status={status}
        handle={linkedHandle}
        userId={userId}
        onUpdated={onSetStatus}
      />
    );
  }
  if (hubLink.isPending) {
    return (
      <SettingsGroup>
        <p className="settings-loading">
          <DotLoader size="sm" label={null} /> Checking aurral.org link…
        </p>
      </SettingsGroup>
    );
  }
  if (!linkedHandle) {
    return (
      <SettingsGroup title="Set up Aurral Connect" note={<SetupIntro />}>
        {hubLink.data?.state === "broken" ? (
          <SettingsRow
            label="Aurral account"
            help="This link stopped working. Relink it in Profile."
            tone="error"
          >
            <SettingsLink to="profile" className="btn btn-primary btn-sm">
              Open Profile
            </SettingsLink>
          </SettingsRow>
        ) : (
          <HubLinkStartRow
            label="Aurral account"
            help="Free. Aurral Connect is a paid add-on to it."
            primary
            showWizard={false}
          />
        )}
      </SettingsGroup>
    );
  }
  return (
    <SetupConnect status={status} handle={linkedHandle} userId={userId} onEnabled={onSetStatus} />
  );
}

export function ConnectSection() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const hubLink = useHubLink();
  const statusQuery = useQuery({
    ...connectStatusQueryOptions,
    refetchInterval: (query) =>
      query.state.data?.enabled && RETRYING_STATES.has(query.state.data.state)
        ? STATUS_POLL_MS
        : false,
  });

  const setStatus = (next: ConnectStatus) => {
    queryClient.setQueryData(queryKeys.connectStatus, next);
    void queryClient.invalidateQueries({ queryKey: queryKeys.connectBackup });
    void queryClient.invalidateQueries({ queryKey: queryKeys.connectAccount(user?.id) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.mySessions(user?.id) });
  };

  return (
    <SettingsPage title="Connect">
      <ConnectSectionContent
        statusQuery={statusQuery}
        hubLink={hubLink}
        userId={user?.id}
        onSetStatus={setStatus}
      />
      <OwnShareOriginGroup />
    </SettingsPage>
  );
}
