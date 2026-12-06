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
import { connectStatusQueryOptions } from "../../../queryOptions.ts";
import { connectClient } from "../../../utils/api/clients/connect.ts";
import { readApiError } from "../../../utils/api/errors.ts";
import { onThisComputer } from "../../../utils/desktop.ts";
import { HOSTED } from "../../../utils/server.ts";
import { AddressRow } from "../components/AddressRow";
import { useMyIdentities } from "../components/ConnectedAccountsSection";
import { HubLinkStartRow } from "../components/HubLinkGroup";
import { SettingsCommitInput, SettingsInput } from "../components/SettingsField";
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

export { useConnectNeedsAttention } from "../settingsIndicators";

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
      Give this server its own address, like https://home.aurral.dev, so everyone on it can listen
      away from home with no router setup. You don&apos;t need it at home.{" "}
      <a href={CONNECT_DOCS} target="_blank" rel="noopener noreferrer" className="settings-link">
        How it works
      </a>
    </>
  );
}

function useConnectAccount(userId: number | undefined, polling = false) {
  return useQuery({
    queryKey: queryKeys.connectAccount(userId),
    queryFn: ({ signal }) => parseResponse(connectClient.account.$get({}, { init: { signal } })),
    enabled: userId != null,
    refetchOnWindowFocus: "always",
    refetchInterval: polling ? 3000 : false,
  });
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
    status.name || (onThisComputer ? "This computer" : "Home Server"),
  );
  const [slug, setSlug] = useState(status.slug || handle.replace(/_/g, "-"));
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

  const loadingAccount = accountQuery.isPending;
  const accountUnavailable = !loadingAccount && !accountQuery.data?.account;
  const entitlement = accountQuery.data?.account?.entitlement ?? null;
  const serverCount = accountQuery.data?.account?.serverCount ?? 0;
  const alreadySubscribed = entitlement?.active === true;
  const trialAvailable = entitlement ? entitlement.trialAvailable : true;
  const normalizedSlug = normalizeSlugInput(effectiveSlug);
  const slugValid = CONNECT_SLUG_PATTERN.test(normalizedSlug);
  const canSubmit =
    !loadingAccount &&
    !accountUnavailable &&
    name.trim().length > 0 &&
    slugValid &&
    !enable.isPending;
  const mustSubscribe =
    !loadingAccount && !accountUnavailable && !alreadySubscribed && !trialAvailable;
  const showFields = customizing || Boolean(slugError) || !slugValid;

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
      !alreadySubscribed ||
      autoStartedRef.current ||
      !canSubmit ||
      enable.isPending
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
  }, [alreadySubscribed, awaitingCheckout, canSubmit, enable, name, normalizedSlug]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!slugValid) {
      setCustomizing(true);
      setSlugError(`Use ${SLUG_HELP}`);
      return;
    }
    setSlugError(null);
    setFormError(null);
    enable.mutate({
      name: name.trim(),
      slug: normalizedSlug,
      startTrial: !alreadySubscribed && trialAvailable,
    });
  };

  const linkedAs = `Linked as @${handle}.`;
  const ctaNote = alreadySubscribed
    ? `Linked as @${handle}${entitlement ? `\u00A0·\u00A0${serverCount} of ${entitlement.maxServers} servers used` : ""}`
    : mustSubscribe
      ? awaitingCheckout
        ? "Waiting for your subscription in Polar. Come back here once checkout finishes."
        : `$5/month or $50/year in Polar. Come back here once you've subscribed. ${linkedAs}`
      : `No card needed. Then $5/month or $50/year to keep it. ${linkedAs}`;

  return (
    <SettingsGroup title="Listen away from home" note={<SetupIntro />}>
      <form onSubmit={handleSubmit}>
        {showFields ? (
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
                onChange={(event) => setName(event.target.value)}
              />
            </SettingsRow>
            <SettingsRow
              label="Address"
              htmlFor={`${formId}-slug`}
              help={
                slugError ??
                (normalizedSlug
                  ? `Your server will be at https://${normalizedSlug}.${status.connectDomain}.`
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
                suffix={`.${status.connectDomain}`}
                value={effectiveSlug}
                onChange={(event) => {
                  setSlugEdited(true);
                  setSlug(event.target.value);
                  if (slugError) setSlugError(null);
                }}
              />
            </SettingsRow>
          </>
        ) : (
          <SettingsRow
            label={name.trim() || "This computer"}
            help={`https://${normalizedSlug}.${status.connectDomain}`}
          >
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                setSlug(effectiveSlug);
                setCustomizing(true);
              }}
            >
              Customize
            </button>
          </SettingsRow>
        )}
        {accountUnavailable ? (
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
        <SettingsActions>
          {mustSubscribe ? (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={openingCheckout}
              onClick={() => {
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
            >
              {openingCheckout ? <DotLoader size="xs" label={null} /> : null}
              Subscribe to Aurral Connect
              <ExternalLink aria-hidden="true" />
            </button>
          ) : (
            <button type="submit" className="btn btn-primary btn-sm" disabled={!canSubmit}>
              {enable.isPending || loadingAccount ? <DotLoader size="xs" label={null} /> : null}
              {enable.isPending
                ? "Turning on…"
                : loadingAccount
                  ? "Checking account…"
                  : alreadySubscribed
                    ? "Turn on Aurral Connect"
                    : "Start 14-day free trial"}
            </button>
          )}
          <span className="settings-group__note">
            {ctaNote}
            {awaitingCheckout && !enable.isPending && !alreadySubscribed ? (
              <>
                {" "}
                <button
                  type="button"
                  className="settings-link"
                  onClick={() => setAwaitingCheckout(false)}
                >
                  Cancel
                </button>
              </>
            ) : null}
          </span>
        </SettingsActions>
      </form>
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

        {status.state === "online" ? (
          <SettingsRow
            label="Online"
            help={<LinkedBillingHelp handle={handle} hubOrigin={status.hubOrigin} />}
          >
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
        ) : status.state === "connecting" ? (
          <SettingsRow
            label={
              <>
                <DotLoader size="xs" label={null} /> Connecting…
              </>
            }
            help={<LinkedBillingHelp handle={handle} hubOrigin={status.hubOrigin} />}
          />
        ) : status.state === "subscription_required" ? (
          <SettingsRow
            label="Subscription needed"
            help={handle ? `Linked as @${handle}` : undefined}
          >
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => openManageAccount({ focus: "connect", hubOrigin: status.hubOrigin })}
            >
              View Connect subscription
            </button>
          </SettingsRow>
        ) : status.state === "replaced" ? (
          <SettingsRow
            label="Disconnected"
            help={<LinkedBillingHelp handle={handle} hubOrigin={status.hubOrigin} />}
          >
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={reconnect.isPending}
              onClick={() => reconnect.mutate()}
            >
              {reconnect.isPending ? <DotLoader size="xs" label={null} /> : null}
              Use this copy
            </button>
          </SettingsRow>
        ) : (
          <SettingsRow
            label="Offline"
            help={<LinkedBillingHelp handle={handle} hubOrigin={status.hubOrigin} />}
          />
        )}

        {status.connectUrl ? (
          <AddressRow label="Connect address" address={status.connectUrl} />
        ) : null}
      </SettingsGroup>

      {status.state === "online" ? (
        <SettingsGroup title="Where to use it">
          <SettingsRow
            label="In a browser or Aurral Desktop"
            help={
              status.allowHubSignIn
                ? `Open ${appHost} or Aurral Desktop and sign in with Aurral, or enter this address.`
                : `Open ${appHost} or Aurral Desktop and enter this address.`
            }
          />
          {!identities.isPending && !hasLocalPassword ? (
            <SettingsRow
              label="Subsonic apps"
              help={
                user?.username
                  ? `Set a local password to connect Subsonic apps like Amperfy, Symfonium, or Feishin (username: ${user.username}).`
                  : "Set a local password to connect Subsonic apps like Amperfy, Symfonium, or Feishin."
              }
            >
              <SettingsLink to="profile/password" className="btn btn-primary btn-sm">
                Set password
              </SettingsLink>
            </SettingsRow>
          ) : user?.username ? (
            <AddressRow
              label="Subsonic apps"
              address={user.username}
              copyLabel="Copy username"
              help="Use the Connect address above with this username and your password, not an API key."
            />
          ) : (
            <SettingsRow
              label="Subsonic apps"
              help="Use this address with your username and password, not an API key."
            />
          )}
          <SettingsRow
            label="People on this server"
            help="Send them this address. They sign in with their username and password, or with a linked Aurral account, at no extra cost."
          />
        </SettingsGroup>
      ) : null}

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
            disabled={update.isPending}
            onCommit={(nextName) => {
              const trimmed = nextName.trim();
              if (trimmed && trimmed !== status.name) update.mutate({ name: trimmed });
            }}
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
            disabled={update.isPending}
            onChange={(event) => {
              setSlugDraft(event.target.value);
              if (slugError) setSlugError(null);
            }}
            onBlur={commitSlugDraft}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commitSlugDraft();
              } else if (event.key === "Escape") {
                setSlugDraft(null);
                setSlugError(null);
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
              disabled={update.isPending}
              onClick={() => update.mutate({ allowHubSignIn: true })}
            >
              Enable
            </button>
          </SettingsRow>
        ) : null}
      </SettingsGroup>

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
    void queryClient.invalidateQueries({ queryKey: queryKeys.connectAccount(user?.id) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.mySessions(user?.id) });
  };

  const status = statusQuery.data;
  const linkedHandle = hubLink.data?.state === "linked" ? hubLink.data.handle : null;

  return (
    <SettingsPage title="Connect">
      {statusQuery.isPending ? (
        <SettingsGroup>
          <p className="settings-loading">
            <DotLoader size="sm" label={null} /> Loading Aurral Connect…
          </p>
        </SettingsGroup>
      ) : statusQuery.isError || !status ? (
        <SettingsGroup>
          <SettingsNote tone="error">
            Couldn&apos;t load Aurral Connect.{" "}
            <button type="button" className="settings-link" onClick={() => statusQuery.refetch()}>
              Try again
            </button>
          </SettingsNote>
        </SettingsGroup>
      ) : !status.available ? (
        status.enabled ? (
          <SettingsGroup title="Connection">
            <SettingsRow
              label="Offline"
              help="aurral.org accounts are off in Users, so Aurral Connect is offline."
            >
              <SettingsLink to="users" className="btn btn-secondary btn-sm">
                Open Users
              </SettingsLink>
            </SettingsRow>
          </SettingsGroup>
        ) : (
          <SettingsGroup>
            <SettingsNote>
              aurral.org accounts are off on this server.{" "}
              <SettingsLink to="users" className="settings-link">
                Turn them on in Users
              </SettingsLink>
              .
            </SettingsNote>
          </SettingsGroup>
        )
      ) : status.enabled ? (
        <ActiveConnect
          status={status}
          handle={linkedHandle}
          userId={user?.id}
          onUpdated={setStatus}
        />
      ) : hubLink.isPending ? (
        <SettingsGroup>
          <p className="settings-loading">
            <DotLoader size="sm" label={null} /> Checking aurral.org link…
          </p>
        </SettingsGroup>
      ) : !linkedHandle ? (
        <SettingsGroup title="Set up Aurral Connect" note={<SetupIntro />}>
          {hubLink.data?.state === "broken" ? (
            <SettingsRow
              label="aurral.org account"
              help="This link stopped working. Relink it in Profile."
              tone="error"
            >
              <SettingsLink to="profile" className="btn btn-primary btn-sm">
                Open Profile
              </SettingsLink>
            </SettingsRow>
          ) : (
            <HubLinkStartRow
              label="aurral.org account"
              help="Free. Aurral Connect is a paid add-on to it."
              primary
              showWizard={false}
            />
          )}
        </SettingsGroup>
      ) : (
        <SetupConnect
          status={status}
          handle={linkedHandle}
          userId={user?.id}
          onEnabled={setStatus}
        />
      )}
    </SettingsPage>
  );
}
