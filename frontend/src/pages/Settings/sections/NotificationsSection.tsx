import { useState, type FormEvent } from "react";
import { parseResponse } from "hono/client";
import PillToggle from "../../../components/PillToggle";
import TooltipButton from "../../../components/TooltipButton";
import { DotLoader } from "../../../components/DotLoader";
import { Trash2 } from "../../../components/icons";
import { downloadClientSettingsClient } from "../../../utils/api/clients/downloadClientSettings.ts";
import { SettingsInput, SettingsTextarea } from "../components/SettingsField";
import { useServerSettings } from "../SettingsProviders";
import { SettingsLink, useSettingsRoute } from "../../../navigation/settingsRoute";
import type { SettingsState } from "../utils";
import {
  NOTIFICATION_EVENTS,
  type NotificationEvent,
} from "../../../../../lib/notificationEvents.ts";
import { configuredStatus, providerStatus } from "../utils/serviceStatus";
import { NewsDetail } from "./discovery/NewsDetail";
import {
  SettingsActions,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  SettingsServiceRow,
  useSettingsItem,
} from "../SettingsLayout";
import { readApiError } from "../../../utils/api/errors.ts";

type Integrations = SettingsState["integrations"];
type Webhook = Integrations["webhooks"][number];
type WebhookHeader = NonNullable<Webhook["headers"]>[number];
type TestStatus = { tone: "success" | "error"; message: string };

const MAX_WEBHOOKS = 5;
const MAX_HEADERS = 10;

const EVENT_LABELS: Record<NotificationEvent, string> = {
  notifyDiscoveryUpdated: "Discover updated",
  notifyFlowDone: "Flow finished",
  notifyRequestMade: "Request made",
  notifyRequestAvailable: "Request available",
  notifyArtistAdded: "Artist added",
  notifyTrackAdded: "Track added",
};

const INBOX_ITEMS = [
  ["releases", "Upcoming releases"],
  ["shows", "Upcoming shows"],
  ["news", "Library artist news"],
  ["recommendedNews", "Recommended artist news"],
  ["discoveries", "Discoveries"],
] as const;

function webhookName(url: string) {
  try {
    return new URL(url).host || url;
  } catch {
    return url || "Webhook";
  }
}

function resolveWebhookItem(webhooks: Webhook[], item: string | null) {
  if (item === "webhook") return { index: null };
  const match = item?.match(/^webhook-(\d+)$/);
  const index = match ? Number(match[1]) : -1;
  return index >= 0 && index < webhooks.length ? { index } : null;
}

function useTest(send: () => Promise<unknown>, success: string, failure: string, label: string) {
  const { showSuccess, showError } = useServerSettings();
  const [testing, setTesting] = useState(false);
  const [status, setStatus] = useState<TestStatus | null>(null);

  const run = async () => {
    setTesting(true);
    setStatus(null);
    try {
      await send();
      setStatus({ tone: "success", message: success });
      showSuccess(success);
    } catch (error) {
      setStatus({ tone: "error", message: failure });
      const reason = readApiError(error);
      showError(`${label} test failed: ${reason.message || reason.error || reason.text}`);
    } finally {
      setTesting(false);
    }
  };

  return { testing, status, run, reset: () => setStatus(null) };
}

function EventToggles({
  idPrefix,
  isOn,
  onChange,
}: {
  idPrefix: string;
  isOn: (event: NotificationEvent) => boolean;
  onChange: (event: NotificationEvent, enabled: boolean) => void;
}) {
  return NOTIFICATION_EVENTS.map((key) => (
    <SettingsRow key={key} label={EVENT_LABELS[key]} htmlFor={`${idPrefix}-${key}`}>
      <PillToggle
        id={`${idPrefix}-${key}`}
        checked={isOn(key)}
        aria-label={EVENT_LABELS[key]}
        onChange={(event) => onChange(key, event.target.checked)}
      />
    </SettingsRow>
  ));
}

function WebhookHeadersRow({
  headers,
  onEdit,
  onRemove,
  onAdd,
}: {
  headers: WebhookHeader[];
  onEdit: (headerIndex: number, patch: Partial<Pick<WebhookHeader, "key" | "value">>) => void;
  onRemove: (headerIndex: number) => void;
  onAdd: () => void;
}) {
  return (
    <SettingsRow label="Headers" stack>
      {headers.map((header, headerIndex) => (
        <div key={headerIndex} className="settings-webhook-header">
          <SettingsInput
            aria-label="Header name"
            placeholder="Header-Name"
            spellCheck={false}
            autoComplete="off"
            value={header.key}
            onChange={(event) => onEdit(headerIndex, { key: event.target.value })}
          />
          <SettingsInput
            aria-label="Header value"
            placeholder="value"
            spellCheck={false}
            autoComplete="off"
            value={header.value}
            onChange={(event) => onEdit(headerIndex, { value: event.target.value })}
          />
          <TooltipButton
            label="Remove header"
            className="btn btn-ghost btn-icon btn-sm"
            onClick={() => onRemove(headerIndex)}
          >
            <Trash2 aria-hidden="true" />
          </TooltipButton>
        </div>
      ))}
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        disabled={headers.length >= MAX_HEADERS}
        onClick={onAdd}
      >
        Add header
      </button>
    </SettingsRow>
  );
}

function WebhookActionBar({
  isNew,
  status,
  testing,
  canTest,
  onTest,
  onCancel,
  onDelete,
}: {
  isNew: boolean;
  status: { tone: "success" | "error"; message: string } | null;
  testing: boolean;
  canTest: boolean;
  onTest: () => void;
  onCancel: () => void;
  onDelete: () => void;
}) {
  return (
    <SettingsActions status={status}>
      <button type="submit" className="btn btn-primary btn-sm">
        {isNew ? "Add webhook" : "Save"}
      </button>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        onClick={onTest}
        disabled={testing || !canTest}
      >
        {testing ? <DotLoader size="xs" label={null} /> : null}
        Send test
      </button>
      {isNew ? (
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
          Cancel
        </button>
      ) : (
        <button type="button" className="btn btn-ghost btn-sm" onClick={onDelete}>
          Delete
        </button>
      )}
    </SettingsActions>
  );
}

function getInitialWebhook(webhooks: Webhook[], index: number | null) {
  const existing = index === null ? undefined : webhooks[index];
  return {
    url: existing?.url ?? "",
    body: existing?.body ?? "",
    headers: existing?.headers ?? [],
    events: existing?.events ?? [],
  };
}

function WebhookDetail({ index }: { index: number | null }) {
  const { settings, updateSettings } = useServerSettings();
  const route = useSettingsRoute();
  const { webhooks } = settings.integrations;
  const initial = getInitialWebhook(webhooks, index);
  const [url, setUrl] = useState(initial.url);
  const [body, setBody] = useState(initial.body);
  const [headers, setHeaders] = useState<WebhookHeader[]>(initial.headers);
  const [events, setEvents] = useState<NotificationEvent[]>(initial.events);
  const [missingUrl, setMissingUrl] = useState(false);
  const draft = { url: url.trim(), body: body.trim() || null, headers };
  const test = useTest(
    () => parseResponse(downloadClientSettingsClient.webhook.test.$post({ json: draft })),
    "Test webhook sent.",
    "Test failed. Check the URL, body, and headers, then retry.",
    "Webhook",
  );

  const save = (next: Webhook[]) =>
    updateSettings({ ...settings, integrations: { ...settings.integrations, webhooks: next } });

  const editHeader = (
    headerIndex: number,
    patch: Partial<Pick<WebhookHeader, "key" | "value">>,
  ) => {
    test.reset();
    setHeaders(headers.map((header, i) => (i === headerIndex ? { ...header, ...patch } : header)));
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draft.url) {
      setMissingUrl(true);
      return;
    }
    const webhook = {
      ...draft,
      headers: headers.filter((header) => header.key.trim() && header.value.trim()),
      events: NOTIFICATION_EVENTS.filter((entry) => events.includes(entry)),
    };
    save(
      index === null
        ? [...webhooks, webhook]
        : webhooks.map((entry, i) => (i === index ? webhook : entry)),
    );
    route.back();
  };

  const remove = () => {
    if (index === null) return;
    save(webhooks.filter((_entry, i) => i !== index));
    route.back();
  };

  const isNew = index === null;
  const actionStatus = missingUrl
    ? ({ tone: "error", message: "Enter a URL." } as const)
    : test.status;

  return (
    <SettingsPage title={isNew ? "Add webhook" : "Webhook"} back="Notifications">
      <form onSubmit={submit}>
        <SettingsGroup>
          <SettingsRow label="URL" htmlFor="webhook-url">
            <SettingsInput
              id="webhook-url"
              type="url"
              placeholder="https://example.com/webhook"
              autoComplete="off"
              value={url}
              onChange={(event) => {
                setMissingUrl(false);
                test.reset();
                setUrl(event.target.value);
              }}
            />
          </SettingsRow>
          <SettingsRow
            label="Body"
            htmlFor="webhook-body"
            help="Optional. With a body Aurral sends a POST, otherwise a GET. $title, $message, $event, $artistName, $albumName, $trackName, $path, $albumPath, $username, and $flowName are filled in."
            stack
          >
            <SettingsTextarea
              id="webhook-body"
              rows={4}
              maxLength={1000}
              spellCheck={false}
              autoComplete="off"
              value={body}
              onChange={(event) => {
                test.reset();
                setBody(event.target.value);
              }}
            />
          </SettingsRow>
          <WebhookHeadersRow
            headers={headers}
            onEdit={editHeader}
            onRemove={(headerIndex) =>
              setHeaders(headers.filter((_header, i) => i !== headerIndex))
            }
            onAdd={() => setHeaders([...headers, { key: "", value: "" }])}
          />
        </SettingsGroup>
        <SettingsGroup title="Events">
          <EventToggles
            idPrefix="webhook"
            isOn={(key) => events.includes(key)}
            onChange={(key, enabled) =>
              setEvents(enabled ? [...events, key] : events.filter((event) => event !== key))
            }
          />
          <WebhookActionBar
            isNew={isNew}
            status={actionStatus}
            testing={test.testing}
            canTest={Boolean(draft.url)}
            onTest={test.run}
            onCancel={route.back}
            onDelete={remove}
          />
        </SettingsGroup>
      </form>
    </SettingsPage>
  );
}

function InboxGroup() {
  const { settings, updateSettings } = useServerSettings();
  const { inbox } = settings;
  const update = (patch: Partial<SettingsState["inbox"]>) =>
    updateSettings({ ...settings, inbox: { ...inbox, ...patch } });

  return (
    <SettingsGroup title="Inbox">
      {INBOX_ITEMS.map(([key, label]) => (
        <SettingsRow key={key} label={label} htmlFor={`inbox-${key}`}>
          <PillToggle
            id={`inbox-${key}`}
            checked={inbox[key] === true}
            aria-label={label}
            onChange={(event) => update({ [key]: event.target.checked })}
          />
        </SettingsRow>
      ))}
    </SettingsGroup>
  );
}

const clamp = (raw: string, min: number, max: number, fallback: number) => {
  const value = Number(raw);
  return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(value))) : fallback;
};

function TicketmasterDetail() {
  const { settings, updateSettings } = useServerSettings();
  const ticketmaster = settings.integrations.ticketmaster;
  const update = (patch: Partial<Integrations["ticketmaster"]>) =>
    updateSettings({
      ...settings,
      integrations: {
        ...settings.integrations,
        ticketmaster: { ...ticketmaster, ...patch },
      },
    });

  return (
    <SettingsPage title="Ticketmaster" back="Notifications">
      <SettingsGroup
        title="API"
        note={
          <>
            Finds shows near you.{" "}
            <a
              href="https://developer-acct.ticketmaster.com/user/login"
              target="_blank"
              rel="noopener noreferrer"
              className="settings-link"
            >
              Get a consumer key
            </a>
          </>
        }
      >
        <SettingsRow label="Consumer key" htmlFor="ticketmaster-api-key">
          <SettingsInput
            id="ticketmaster-api-key"
            type="password"
            autoComplete="off"
            value={ticketmaster.apiKey || ""}
            onChange={(event) => update({ apiKey: event.target.value })}
          />
        </SettingsRow>
        <SettingsRow label="Search radius" htmlFor="ticketmaster-radius" help="Miles, 5 to 250.">
          <SettingsInput
            id="ticketmaster-radius"
            type="number"
            min={5}
            max={250}
            step={5}
            value={ticketmaster.searchRadiusMiles}
            onChange={(event) =>
              update({ searchRadiusMiles: clamp(event.target.value, 5, 250, 250) })
            }
          />
        </SettingsRow>
      </SettingsGroup>
    </SettingsPage>
  );
}

export function NotificationsSection() {
  const { settings, health } = useServerSettings();
  const item = useSettingsItem();
  const { webhooks } = settings.integrations;
  const webhookItem = resolveWebhookItem(webhooks, item);

  if (item === "ticketmaster") return <TicketmasterDetail />;
  if (item === "news") return <NewsDetail />;
  if (webhookItem) return <WebhookDetail key={item} index={webhookItem.index} />;

  return (
    <SettingsPage title="Notifications">
      <InboxGroup />
      <SettingsGroup
        title="Sources"
        note="Feeds upcoming shows and artist news into Discover and your inbox."
      >
        <SettingsServiceRow
          to="notifications/ticketmaster"
          name="Ticketmaster"
          status={configuredStatus(Boolean(health?.ticketmasterConfigured))}
        />
        <SettingsServiceRow
          to="notifications/news"
          name="News"
          status={providerStatus(settings.integrations.news.enabled, true)}
        />
      </SettingsGroup>
      <SettingsGroup
        title="Webhooks"
        actions={
          webhooks.length < MAX_WEBHOOKS ? (
            <SettingsLink to="notifications/webhook" className="btn btn-secondary btn-sm">
              Add webhook
            </SettingsLink>
          ) : null
        }
      >
        {webhooks.length === 0 ? (
          <p className="settings-group__note">No webhooks yet.</p>
        ) : (
          webhooks.map((webhook, index) => (
            <SettingsServiceRow
              key={`${webhook.url}-${index}`}
              to={`notifications/webhook-${index}`}
              name={webhookName(webhook.url)}
              detail={
                webhook.events?.length
                  ? webhook.events.map((event) => EVENT_LABELS[event]).join(", ")
                  : "No events"
              }
            />
          ))
        )}
      </SettingsGroup>
    </SettingsPage>
  );
}
