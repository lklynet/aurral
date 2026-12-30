import type { D1Database, D1Result } from "@cloudflare/workers-types/index.ts";
import * as v from "valibot";
import {
  CONNECT_ASSERTION_TTL_MS,
  CONNECT_MAX_SERVERS_DEFAULT,
  CONNECT_MAX_USERS_PER_SERVER,
  CONNECT_SLUG_HOLD_MS,
  CONNECT_SLUG_PATTERN,
  CONNECT_TICKET_TTL_MS,
  CONNECT_TRIAL_MS,
  normalizeLanHints,
  parseEd25519PrivateJwk,
  sha256Base64Url,
  signConnectToken,
  toBase64Url,
  type ConnectPublicJwk,
} from "../../lib/connectTokens.ts";
import { isRecord } from "../../lib/isRecord.ts";
import { allowedText } from "./handles.ts";
import { sha256Hex } from "./instances.ts";
import { ACCOUNT_LINKS_SQL, type LinkSummary } from "./links.ts";
import type { PolarBillingInterval, PolarSubscriptionEvent } from "./polar.ts";

let cachedSigningKey: {
  raw: string;
  parsed: NonNullable<Awaited<ReturnType<typeof parseEd25519PrivateJwk>>>;
} | null = null;

async function getParsedSigningKey(signingKey: string) {
  if (cachedSigningKey?.raw === signingKey) return cachedSigningKey.parsed;
  const parsed = await parseEd25519PrivateJwk(signingKey);
  if (parsed) cachedSigningKey = { raw: signingKey, parsed };
  return parsed;
}

const strOrNull = (row: Record<string, unknown>, key: string): string | null =>
  typeof row[key] === "string" ? row[key] : null;

const numOrNull = (row: Record<string, unknown>, key: string): number | null =>
  typeof row[key] === "number" ? row[key] : null;

function firstBatchRecord(result: D1Result<unknown> | undefined): Record<string, unknown> | null {
  const row = result?.results[0];
  return isRecord(row) ? row : null;
}

function batchString(result: D1Result<unknown> | undefined, key: string): string | null {
  const row = firstBatchRecord(result);
  return row ? strOrNull(row, key) : null;
}

function batchNumber(result: D1Result<unknown> | undefined, key: string): number | null {
  const row = firstBatchRecord(result);
  return row ? numOrNull(row, key) : null;
}

function parseEntitlementRecord(row: Record<string, unknown> | null): EntitlementRow | null {
  if (!row) return null;
  const accountId = strOrNull(row, "account_id");
  const status = strOrNull(row, "status");
  const maxServers = numOrNull(row, "max_servers");
  const updatedAt = numOrNull(row, "updated_at");
  if (!accountId || !status || maxServers === null || updatedAt === null) return null;
  return {
    account_id: accountId,
    status,
    max_servers: maxServers,
    current_period_end: numOrNull(row, "current_period_end"),
    trial_used_at: numOrNull(row, "trial_used_at"),
    updated_at: updatedAt,
    polar_customer_id: strOrNull(row, "polar_customer_id"),
    polar_subscription_id: strOrNull(row, "polar_subscription_id"),
    cancel_at_period_end: numOrNull(row, "cancel_at_period_end") ?? 0,
    billing_interval: strOrNull(row, "billing_interval"),
    polar_event_at: numOrNull(row, "polar_event_at"),
  };
}

function parseOwnedServerRecords(result: D1Result<unknown> | undefined): OwnedServerRow[] {
  const out: OwnedServerRow[] = [];
  for (const raw of result?.results ?? []) {
    if (!isRecord(raw)) continue;
    const instanceId = strOrNull(raw, "instance_id");
    const name = strOrNull(raw, "name");
    const online = numOrNull(raw, "online");
    const slug = strOrNull(raw, "slug");
    if (!instanceId || !name || online === null || !slug) continue;
    out.push({
      instance_id: instanceId,
      name,
      online,
      last_seen_at: numOrNull(raw, "last_seen_at"),
      slug,
    });
  }
  return out;
}

function parseLinkSummaryRecords(result: D1Result<unknown> | undefined): LinkSummary[] {
  const out: LinkSummary[] = [];
  for (const raw of result?.results ?? []) {
    if (!isRecord(raw)) continue;
    const id = strOrNull(raw, "id");
    const instanceId = strOrNull(raw, "instance_id");
    const userName = strOrNull(raw, "user_name");
    const linkedAt = numOrNull(raw, "linked_at");
    const publicCount = numOrNull(raw, "public_count");
    if (!id || !instanceId || !userName || linkedAt === null || publicCount === null) continue;
    out.push({
      id,
      instance_id: instanceId,
      user_name: userName,
      linked_at: linkedAt,
      public_count: publicCount,
    });
  }
  return out;
}

const CONNECT_AUTH_CODE_MS = 2 * 60 * 1000;
const CONNECT_CLIENT_TOKEN_MS = 30 * 24 * 60 * 60 * 1000;

export const CONNECT_CLIENTS = ["hosted", "desktop", "mobile", "web"] as const;
export type ConnectClientId = (typeof CONNECT_CLIENTS)[number];

type EntitlementStatus = "none" | "trial" | "active" | "past_due" | "canceled";
type SlugProblem = "invalid" | "reserved" | "not_allowed" | "taken";

const OFFICIAL_SLUGS = ["aurral", "lklynet"];

const RESERVED_SLUGS = new Set([
  "relay",
  "us",
  "eu",
  "ap",
  "api",
  "www",
  "mail",
  "status",
  "admin",
  "administrator",
  "auth",
  "connect",
  "music",
  "hub",
  "docs",
  "data",
  "share",
  "app",
  "cdn",
  "static",
  "staging",
  "dev",
  "test",
  "root",
  "system",
  "support",
  "help",
  "home",
  "official",
  "staff",
  "mod",
  "moderator",
  "team",
  "account",
  "settings",
  "link",
  "null",
  "undefined",
  "lidarr",
  "brainzmash",
]);

const lanHintsListSchema = v.array(v.string());

type EntitlementRow = {
  account_id: string;
  status: string;
  max_servers: number;
  current_period_end: number | null;
  trial_used_at: number | null;
  updated_at: number;
  polar_customer_id?: string | null;
  polar_subscription_id?: string | null;
  cancel_at_period_end?: number;
  billing_interval?: string | null;
  polar_event_at?: number | null;
};

type ConnectEntitlementSummary = {
  status: EntitlementStatus;
  active: boolean;
  maxServers: number;
  currentPeriodEnd: number | null;
  trialAvailable: boolean;
};

export type ConnectBillingSummary = ConnectEntitlementSummary & {
  polarCustomerId: string | null;
  polarSubscriptionId: string | null;
  cancelAtPeriodEnd: boolean;
  billingInterval: PolarBillingInterval | null;
};

export type OwnedConnectServer = {
  instanceId: string;
  name: string;
  slug: string;
  connectUrl: string;
  online: boolean;
  lastSeenAt: number | null;
};

const normalizeSlug = (input: string) => input.trim().toLowerCase();

function checkSlug(slug: string): Exclude<SlugProblem, "taken"> | null {
  if (!CONNECT_SLUG_PATTERN.test(slug) || slug.startsWith("xn--")) return "invalid";
  if (RESERVED_SLUGS.has(slug) || OFFICIAL_SLUGS.some((name) => slug.includes(name))) {
    return "reserved";
  }
  if (!allowedText(slug.replace(/-/g, " "))) return "not_allowed";
  return null;
}

const connectOriginFor = (slug: string, connectDomain: string) =>
  `https://${slug}.${connectDomain}`;

function parseLanHints(raw: string): string[] {
  try {
    const parsed = v.safeParse(lanHintsListSchema, JSON.parse(raw));
    return parsed.success ? normalizeLanHints(parsed.output) : [];
  } catch {
    return [];
  }
}

function normalizeStatus(status: string): EntitlementStatus {
  if (status === "trial" || status === "active" || status === "past_due" || status === "canceled") {
    return status;
  }
  return "none";
}

function isEntitlementActive(
  row: Pick<EntitlementRow, "status" | "current_period_end"> | null,
  now = Date.now(),
): boolean {
  if (!row) return false;
  if (row.status !== "trial" && row.status !== "active" && row.status !== "past_due") return false;
  return row.current_period_end === null || row.current_period_end > now;
}

function toEntitlementSummary(
  row: EntitlementRow | null | undefined,
  now: number,
): ConnectEntitlementSummary {
  if (!row) {
    return {
      status: "none",
      active: false,
      maxServers: CONNECT_MAX_SERVERS_DEFAULT,
      currentPeriodEnd: null,
      trialAvailable: true,
    };
  }
  return {
    status: normalizeStatus(row.status),
    active: isEntitlementActive(row, now),
    maxServers: row.max_servers,
    currentPeriodEnd: row.current_period_end,
    trialAvailable: row.trial_used_at === null,
  };
}

export async function getEntitlement(
  db: D1Database,
  accountId: string,
  now = Date.now(),
): Promise<ConnectEntitlementSummary> {
  const row = await db
    .prepare(
      "SELECT account_id, status, max_servers, current_period_end, trial_used_at, updated_at FROM connect_entitlements WHERE account_id = ?",
    )
    .bind(accountId)
    .first<EntitlementRow>();
  return toEntitlementSummary(row, now);
}

function baseSlugFromHandle(handle: string | null): string {
  const cleaned = (handle ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 26)
    .replace(/-+$/, "");
  return cleaned.length >= 3 ? cleaned : "home";
}

async function suggestConnectSlugForHandle(
  db: D1Database,
  handle: string | null,
  claimant: SlugClaimant,
  now: number,
): Promise<string | null> {
  const base = baseSlugFromHandle(handle);
  const candidates = [base, `${base}-2`, `${base}-3`, `${base}-4`, `${base}-5`];
  const rows = (
    await db
      .prepare(
        "SELECT slug, instance_id, released_at, released_by FROM connect_slugs WHERE slug IN (?, ?, ?, ?, ?)",
      )
      .bind(...candidates)
      .all<SlugRow & { slug: string }>()
  ).results;
  const bySlug = new Map(rows.map((row) => [row.slug, row]));
  for (const candidate of candidates) {
    if (
      checkSlug(candidate) === null &&
      !isSlugHeld(bySlug.get(candidate) ?? null, claimant, now)
    ) {
      return candidate;
    }
  }
  const suffix = toBase64Url(crypto.getRandomValues(new Uint8Array(4)))
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 5);
  const fallback = `${base.slice(0, 22).replace(/-+$/, "") || "home"}-${suffix || "home"}`;
  return checkSlug(fallback) === null ? fallback : null;
}

export async function getConnectAccountSummary(
  db: D1Database,
  accountId: string,
  instanceId?: string,
  now = Date.now(),
) {
  const statements = [
    db
      .prepare(
        "SELECT account_id, status, max_servers, current_period_end, trial_used_at, updated_at FROM connect_entitlements WHERE account_id = ?",
      )
      .bind(accountId),
    db
      .prepare("SELECT COUNT(*) AS count FROM connect_servers WHERE owner_account_id = ?")
      .bind(accountId),
  ];
  if (instanceId) {
    statements.push(db.prepare("SELECT handle FROM handles WHERE account_id = ?").bind(accountId));
  }
  const results = await db.batch(statements);
  const entitlementRow = parseEntitlementRecord(firstBatchRecord(results[0]));
  const serverCount = batchNumber(results[1], "count") ?? 0;
  const suggestedSlug = instanceId
    ? await suggestConnectSlugForHandle(
        db,
        batchString(results[2], "handle"),
        { instanceId, ownerAccountId: accountId },
        now,
      )
    : null;
  return {
    entitlement: toEntitlementSummary(entitlementRow, now),
    serverCount,
    suggestedSlug,
  };
}

function normalizeBillingInterval(value: string | null | undefined): PolarBillingInterval | null {
  return value === "month" || value === "year" ? value : null;
}

function toBillingSummary(
  row: EntitlementRow | null | undefined,
  now: number,
): ConnectBillingSummary {
  if (!row) {
    return {
      status: "none",
      active: false,
      maxServers: CONNECT_MAX_SERVERS_DEFAULT,
      currentPeriodEnd: null,
      trialAvailable: true,
      polarCustomerId: null,
      polarSubscriptionId: null,
      cancelAtPeriodEnd: false,
      billingInterval: null,
    };
  }
  return {
    status: normalizeStatus(row.status),
    active: isEntitlementActive(row, now),
    maxServers: row.max_servers,
    currentPeriodEnd: row.current_period_end,
    trialAvailable: row.trial_used_at === null,
    polarCustomerId: row.polar_customer_id ?? null,
    polarSubscriptionId: row.polar_subscription_id ?? null,
    cancelAtPeriodEnd: row.cancel_at_period_end === 1,
    billingInterval: normalizeBillingInterval(row.billing_interval),
  };
}

const BILLING_ENTITLEMENT_SQL = `SELECT account_id, status, max_servers, current_period_end, trial_used_at, updated_at,
              polar_customer_id, polar_subscription_id, cancel_at_period_end, billing_interval, polar_event_at
       FROM connect_entitlements
       WHERE account_id = ?`;

const OWNED_SERVERS_SQL = `SELECT s.instance_id, s.name, s.online, s.last_seen_at, sl.slug
       FROM connect_servers s
       JOIN connect_slugs sl ON sl.instance_id = s.instance_id
       WHERE s.owner_account_id = ?
       ORDER BY s.created_at ASC`;

type OwnedServerRow = {
  instance_id: string;
  name: string;
  online: number;
  last_seen_at: number | null;
  slug: string;
};

function toOwnedConnectServer(row: OwnedServerRow, connectDomain: string): OwnedConnectServer {
  return {
    instanceId: row.instance_id,
    name: row.name,
    slug: row.slug,
    connectUrl: connectOriginFor(row.slug, connectDomain),
    online: row.online === 1,
    lastSeenAt: row.last_seen_at,
  };
}

export async function getConnectBillingSummary(
  db: D1Database,
  accountId: string,
  now = Date.now(),
): Promise<ConnectBillingSummary> {
  const row = await db.prepare(BILLING_ENTITLEMENT_SQL).bind(accountId).first<EntitlementRow>();
  return toBillingSummary(row, now);
}

export async function getConnectAccountIdentity(db: D1Database, accountId: string) {
  const [handleRes, providerRes, emailRes] = await db.batch([
    db.prepare("SELECT handle FROM handles WHERE account_id = ?").bind(accountId),
    db.prepare("SELECT provider FROM identities WHERE account_id = ?").bind(accountId),
    db.prepare("SELECT email FROM accounts WHERE id = ?").bind(accountId),
  ]);
  return {
    handle: batchString(handleRes, "handle"),
    provider: batchString(providerRes, "provider"),
    email: batchString(emailRes, "email"),
  };
}

export async function getConnectProfileData(
  db: D1Database,
  accountId: string,
  connectDomain: string,
  now = Date.now(),
) {
  const [handleRes, providerRes, emailRes, linksRes, billingRes, ownedRes] = await db.batch([
    db.prepare("SELECT handle FROM handles WHERE account_id = ?").bind(accountId),
    db.prepare("SELECT provider FROM identities WHERE account_id = ?").bind(accountId),
    db.prepare("SELECT email FROM accounts WHERE id = ?").bind(accountId),
    db.prepare(ACCOUNT_LINKS_SQL).bind(accountId),
    db.prepare(BILLING_ENTITLEMENT_SQL).bind(accountId),
    db.prepare(OWNED_SERVERS_SQL).bind(accountId),
  ]);
  const entitlementRow = parseEntitlementRecord(firstBatchRecord(billingRes));
  return {
    handle: batchString(handleRes, "handle"),
    provider: batchString(providerRes, "provider"),
    email: batchString(emailRes, "email"),
    links: parseLinkSummaryRecords(linksRes),
    entitlement: toBillingSummary(entitlementRow, now),
    ownedServers: parseOwnedServerRecords(ownedRes).map((row) =>
      toOwnedConnectServer(row, connectDomain),
    ),
  };
}

export function hasManagedPolarSubscription(entitlement: ConnectBillingSummary): boolean {
  return Boolean(
    entitlement.polarSubscriptionId &&
    (entitlement.status === "active" ||
      entitlement.status === "trial" ||
      entitlement.status === "past_due"),
  );
}

export async function getOwnedConnectServer(
  db: D1Database,
  accountId: string,
  instanceId: string,
  connectDomain: string,
): Promise<OwnedConnectServer | null> {
  const row = await db
    .prepare(
      `SELECT s.instance_id, s.name, s.online, s.last_seen_at, sl.slug
       FROM connect_servers s
       JOIN connect_slugs sl ON sl.instance_id = s.instance_id
       WHERE s.owner_account_id = ? AND s.instance_id = ?`,
    )
    .bind(accountId, instanceId)
    .first<{
      instance_id: string;
      name: string;
      online: number;
      last_seen_at: number | null;
      slug: string;
    }>();
  if (!row) return null;
  return {
    instanceId: row.instance_id,
    name: row.name,
    slug: row.slug,
    connectUrl: connectOriginFor(row.slug, connectDomain),
    online: row.online === 1,
    lastSeenAt: row.last_seen_at,
  };
}

function mapPolarSubscriptionState(
  event: PolarSubscriptionEvent,
  now: number,
): {
  status: Exclude<EntitlementStatus, "none">;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: number | null;
} | null {
  if (event.type === "subscription.revoked") {
    const periodEnd = event.currentPeriodEnd !== null ? Math.min(event.currentPeriodEnd, now) : now;
    return { status: "canceled", cancelAtPeriodEnd: false, currentPeriodEnd: periodEnd };
  }
  if (event.type === "subscription.past_due" || event.status === "past_due") {
    return {
      status: "past_due",
      cancelAtPeriodEnd: event.cancelAtPeriodEnd,
      currentPeriodEnd: event.currentPeriodEnd,
    };
  }
  if (event.status === "active") {
    return {
      status: "active",
      cancelAtPeriodEnd: event.cancelAtPeriodEnd,
      currentPeriodEnd: event.currentPeriodEnd,
    };
  }
  if (event.status === "trialing") {
    return {
      status: "trial",
      cancelAtPeriodEnd: event.cancelAtPeriodEnd,
      currentPeriodEnd: event.currentPeriodEnd,
    };
  }
  if (
    event.status === "canceled" ||
    event.status === "unpaid" ||
    event.status === "incomplete_expired"
  ) {
    return {
      status: "canceled",
      cancelAtPeriodEnd: false,
      currentPeriodEnd: event.currentPeriodEnd,
    };
  }
  return null;
}

async function accountExists(db: D1Database, id: string): Promise<boolean> {
  return (
    (await db.prepare("SELECT id FROM accounts WHERE id = ?").bind(id).first<string>("id")) !== null
  );
}

async function resolvePolarAccountId(
  db: D1Database,
  event: PolarSubscriptionEvent,
): Promise<string | null> {
  if (event.metadataAccountId) {
    return (await accountExists(db, event.metadataAccountId)) ? event.metadataAccountId : null;
  }
  if (event.customerExternalId && (await accountExists(db, event.customerExternalId))) {
    return event.customerExternalId;
  }
  const bySub = await db
    .prepare("SELECT account_id FROM connect_entitlements WHERE polar_subscription_id = ?")
    .bind(event.subscriptionId)
    .first<string>("account_id");
  if (bySub) return bySub;
  if (!event.polarCustomerId) return null;
  return (
    (await db
      .prepare("SELECT account_id FROM connect_entitlements WHERE polar_customer_id = ?")
      .bind(event.polarCustomerId)
      .first<string>("account_id")) ?? null
  );
}

export async function applyPolarSubscriptionEvent(
  db: D1Database,
  event: PolarSubscriptionEvent,
  options: {
    allowedProductIds: readonly string[];
    webhookTimestampMs?: number;
    now?: number;
  },
) {
  const now = options.now ?? Date.now();
  const allowedProducts = options.allowedProductIds;
  if (
    allowedProducts.length === 0 ||
    !event.productId ||
    !allowedProducts.includes(event.productId)
  ) {
    return { applied: false as const, reason: "product_mismatch" as const };
  }

  const mapped = mapPolarSubscriptionState(event, now);
  if (!mapped) {
    return { applied: false as const, reason: "ignored_status" as const };
  }

  const accountId = await resolvePolarAccountId(db, event);
  if (!accountId) {
    return { applied: false as const, reason: "unknown_account" as const };
  }

  const polarCustomerIdForAccount =
    event.customerExternalId === accountId ? event.polarCustomerId : null;
  const eventTimestamp = event.eventTimestamp ?? options.webhookTimestampMs ?? now;
  const subscriptionCreatedAt = event.subscriptionCreatedAt;
  const result = await db
    .prepare(
      `INSERT INTO connect_entitlements (
         account_id, status, max_servers, current_period_end, trial_used_at, updated_at,
         polar_customer_id, polar_subscription_id, polar_subscription_created_at,
         cancel_at_period_end, billing_interval, polar_event_at
       )
       VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
       ON CONFLICT (account_id) DO UPDATE SET
         status = excluded.status,
         current_period_end = excluded.current_period_end,
         trial_used_at = COALESCE(connect_entitlements.trial_used_at, excluded.trial_used_at),
         updated_at = excluded.updated_at,
         polar_customer_id = CASE
           WHEN connect_entitlements.polar_subscription_id = excluded.polar_subscription_id
             THEN COALESCE(excluded.polar_customer_id, connect_entitlements.polar_customer_id)
           ELSE excluded.polar_customer_id
         END,
         polar_subscription_id = excluded.polar_subscription_id,
         polar_subscription_created_at = CASE
           WHEN connect_entitlements.polar_subscription_id = excluded.polar_subscription_id
             THEN COALESCE(connect_entitlements.polar_subscription_created_at, excluded.polar_subscription_created_at)
           ELSE excluded.polar_subscription_created_at
         END,
         cancel_at_period_end = excluded.cancel_at_period_end,
         billing_interval = COALESCE(excluded.billing_interval, connect_entitlements.billing_interval),
         polar_event_at = excluded.polar_event_at
       WHERE (
         connect_entitlements.polar_subscription_id IS NULL
         OR (
           connect_entitlements.polar_subscription_id = excluded.polar_subscription_id
           AND (
             connect_entitlements.polar_event_at IS NULL
             OR excluded.polar_event_at > connect_entitlements.polar_event_at
             OR (
               excluded.polar_event_at = connect_entitlements.polar_event_at
               AND (connect_entitlements.status != 'canceled' OR excluded.status = 'canceled')
             )
           )
         )
         OR (
           connect_entitlements.polar_subscription_id != excluded.polar_subscription_id
           AND excluded.polar_subscription_created_at IS NOT NULL
           AND (
             connect_entitlements.polar_subscription_created_at IS NULL
             OR excluded.polar_subscription_created_at >= connect_entitlements.polar_subscription_created_at
           )
           AND NOT (
             excluded.status = 'canceled'
             AND connect_entitlements.status IN ('trial', 'active', 'past_due')
             AND (connect_entitlements.current_period_end IS NULL OR connect_entitlements.current_period_end > ?12)
           )
         )
       )`,
    )
    .bind(
      accountId,
      mapped.status,
      CONNECT_MAX_SERVERS_DEFAULT,
      mapped.currentPeriodEnd,
      now,
      polarCustomerIdForAccount,
      event.subscriptionId,
      subscriptionCreatedAt,
      mapped.cancelAtPeriodEnd ? 1 : 0,
      event.billingInterval,
      eventTimestamp,
      now,
    )
    .run();

  if (!result.meta.changes) {
    return { applied: false as const, reason: "stale_event" as const };
  }
  return { applied: true as const, accountId, status: mapped.status };
}

export async function startConnectTrial(
  db: D1Database,
  accountId: string,
  now = Date.now(),
): Promise<"started" | "already_active" | "already_used"> {
  const existing = await db
    .prepare(
      "SELECT account_id, status, max_servers, current_period_end, trial_used_at, updated_at FROM connect_entitlements WHERE account_id = ?",
    )
    .bind(accountId)
    .first<EntitlementRow>();
  if (isEntitlementActive(existing, now)) return "already_active";
  if (existing?.trial_used_at !== null && existing?.trial_used_at !== undefined) {
    return "already_used";
  }
  const periodEnd = now + CONNECT_TRIAL_MS;
  const result = await db
    .prepare(
      `INSERT INTO connect_entitlements (account_id, status, max_servers, current_period_end, trial_used_at, updated_at)
       VALUES (?1, 'trial', ?2, ?3, ?4, ?4)
       ON CONFLICT (account_id) DO UPDATE SET
         status = 'trial',
         current_period_end = excluded.current_period_end,
         trial_used_at = excluded.trial_used_at,
         updated_at = excluded.updated_at
       WHERE connect_entitlements.trial_used_at IS NULL`,
    )
    .bind(accountId, CONNECT_MAX_SERVERS_DEFAULT, periodEnd, now)
    .run();
  return result.meta.changes > 0 ? "started" : "already_used";
}

export async function setConnectEntitlement(
  db: D1Database,
  accountId: string,
  update: {
    status: Exclude<EntitlementStatus, "none">;
    maxServers?: number;
    currentPeriodEnd: number | null;
  },
  now = Date.now(),
) {
  const maxServers = update.maxServers ?? CONNECT_MAX_SERVERS_DEFAULT;
  await db
    .prepare(
      `INSERT INTO connect_entitlements (account_id, status, max_servers, current_period_end, trial_used_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, CASE WHEN ?2 = 'trial' THEN ?5 ELSE NULL END, ?5)
       ON CONFLICT (account_id) DO UPDATE SET
         status = excluded.status,
         max_servers = excluded.max_servers,
         current_period_end = excluded.current_period_end,
         trial_used_at = COALESCE(connect_entitlements.trial_used_at, excluded.trial_used_at),
         updated_at = excluded.updated_at`,
    )
    .bind(accountId, update.status, maxServers, update.currentPeriodEnd, now)
    .run();
}

type SlugRow = {
  instance_id: string | null;
  released_at: number | null;
  released_by: string | null;
};
type SlugClaimant = { instanceId: string; ownerAccountId: string };

function findSlug(db: D1Database, slug: string) {
  return db
    .prepare("SELECT instance_id, released_at, released_by FROM connect_slugs WHERE slug = ?")
    .bind(slug)
    .first<SlugRow>();
}

function isSlugHeld(row: SlugRow | null, claimant: SlugClaimant, now: number) {
  if (!row) return false;
  if (row.instance_id !== null) return row.instance_id !== claimant.instanceId;
  if (row.released_at === null) return true;
  return (
    row.released_by !== claimant.ownerAccountId && row.released_at > now - CONNECT_SLUG_HOLD_MS
  );
}

async function claimSlugForInstance(
  db: D1Database,
  claimant: SlugClaimant,
  rawSlug: string,
  now = Date.now(),
): Promise<{ ok: true; slug: string } | { ok: false; error: SlugProblem }> {
  const { instanceId, ownerAccountId } = claimant;
  const slug = normalizeSlug(rawSlug);
  const problem = checkSlug(slug);
  if (problem) return { ok: false, error: problem };

  const current = await db
    .prepare("SELECT slug FROM connect_slugs WHERE instance_id = ?")
    .bind(instanceId)
    .first<string>("slug");
  if (current === slug) return { ok: true, slug };

  if (isSlugHeld(await findSlug(db, slug), claimant, now)) return { ok: false, error: "taken" };

  const statements = [];
  if (current) {
    statements.push(
      db
        .prepare(
          "UPDATE connect_slugs SET instance_id = NULL, released_at = ?, released_by = ? WHERE slug = ? AND instance_id = ?",
        )
        .bind(now, ownerAccountId, current, instanceId),
    );
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO connect_slugs (slug, instance_id, released_at, released_by)
         VALUES (?1, ?2, NULL, NULL)
         ON CONFLICT (slug) DO UPDATE SET
           instance_id = excluded.instance_id, released_at = NULL, released_by = NULL
         WHERE connect_slugs.instance_id IS NULL
           AND connect_slugs.released_at IS NOT NULL
           AND (connect_slugs.released_at <= ?3 OR connect_slugs.released_by = ?4)`,
      )
      .bind(slug, instanceId, now - CONNECT_SLUG_HOLD_MS, ownerAccountId),
  );
  const results = await db.batch(statements);
  const claimResult = results.at(-1);
  if (!claimResult?.meta.changes) {
    if (current) {
      await db
        .prepare(
          "UPDATE connect_slugs SET instance_id = ?, released_at = NULL, released_by = NULL WHERE slug = ? AND instance_id IS NULL",
        )
        .bind(instanceId, current)
        .run();
    }
    return { ok: false, error: "taken" };
  }
  return { ok: true, slug };
}

async function upsertConnectServerRow(
  db: D1Database,
  params: { instanceId: string; ownerAccountId: string; name: string },
  lanHintsJson: string,
  maxServers: number,
  now: number,
): Promise<
  | { ok: true; createdServer: boolean }
  | { ok: false; error: "server_already_owned" | "server_limit_reached" }
> {
  const inserted = await db
    .prepare(
      `INSERT INTO connect_servers (instance_id, owner_account_id, name, lan_hints, online, last_seen_at, created_at, updated_at)
       SELECT ?1, ?2, ?3, ?4, 0, NULL, ?5, ?5
       WHERE NOT EXISTS (SELECT 1 FROM connect_servers WHERE instance_id = ?1)
         AND (SELECT COUNT(*) FROM connect_servers WHERE owner_account_id = ?2) < ?6`,
    )
    .bind(params.instanceId, params.ownerAccountId, params.name, lanHintsJson, now, maxServers)
    .run();
  if (inserted.meta.changes > 0) return { ok: true, createdServer: true };

  const updated = await db
    .prepare(
      "UPDATE connect_servers SET name = ?, lan_hints = ?, updated_at = ? WHERE instance_id = ? AND owner_account_id = ?",
    )
    .bind(params.name, lanHintsJson, now, params.instanceId, params.ownerAccountId)
    .run();
  if (updated.meta.changes > 0) return { ok: true, createdServer: false };

  const owner = await db
    .prepare("SELECT owner_account_id FROM connect_servers WHERE instance_id = ?")
    .bind(params.instanceId)
    .first<string>("owner_account_id");
  return {
    ok: false,
    error:
      owner && owner !== params.ownerAccountId ? "server_already_owned" : "server_limit_reached",
  };
}

export async function registerConnectServer(
  db: D1Database,
  params: {
    instanceId: string;
    ownerAccountId: string;
    slug: string;
    name: string;
    lanHints?: readonly string[];
    startTrial?: boolean;
    connectDomain: string;
    now?: number;
  },
) {
  const now = params.now ?? Date.now();
  const slug = normalizeSlug(params.slug);
  const slugProblem = checkSlug(slug);
  if (slugProblem) return { ok: false as const, error: `slug_${slugProblem}` as const };
  if (isSlugHeld(await findSlug(db, slug), params, now)) {
    return { ok: false as const, error: "slug_taken" as const };
  }

  if (params.startTrial) {
    await startConnectTrial(db, params.ownerAccountId, now);
  }
  const entitlement = await getEntitlement(db, params.ownerAccountId, now);
  if (!entitlement.active) return { ok: false as const, error: "subscription_required" as const };

  const lanHints = normalizeLanHints(params.lanHints ?? []);
  const upserted = await upsertConnectServerRow(
    db,
    params,
    JSON.stringify(lanHints),
    entitlement.maxServers,
    now,
  );
  if (!upserted.ok) return upserted;
  const { createdServer } = upserted;

  const claimed = await claimSlugForInstance(db, params, slug, now);
  if (!claimed.ok) {
    if (createdServer) {
      await db
        .prepare(
          `DELETE FROM connect_servers
           WHERE instance_id = ?1
             AND owner_account_id = ?2
             AND NOT EXISTS (SELECT 1 FROM connect_slugs WHERE instance_id = ?1)`,
        )
        .bind(params.instanceId, params.ownerAccountId)
        .run();
    }
    return { ok: false as const, error: `slug_${claimed.error}` as const };
  }

  return {
    ok: true as const,
    server: {
      instanceId: params.instanceId,
      slug: claimed.slug,
      connectUrl: connectOriginFor(claimed.slug, params.connectDomain),
      name: params.name,
      lanHints,
    },
    entitlement,
  };
}

export async function updateConnectServer(
  db: D1Database,
  params: {
    instanceId: string;
    ownerAccountId: string;
    name?: string;
    slug?: string;
    lanHints?: readonly string[];
    connectDomain: string;
    now?: number;
  },
) {
  const now = params.now ?? Date.now();
  const row = await db
    .prepare(
      `SELECT s.instance_id, s.owner_account_id, s.name, s.lan_hints, sl.slug
       FROM connect_servers s
       LEFT JOIN connect_slugs sl ON sl.instance_id = s.instance_id
       WHERE s.instance_id = ?`,
    )
    .bind(params.instanceId)
    .first<{
      instance_id: string;
      owner_account_id: string;
      name: string;
      lan_hints: string;
      slug: string | null;
    }>();
  if (!row) return { ok: false as const, error: "not_found" as const };
  if (row.owner_account_id !== params.ownerAccountId) {
    return { ok: false as const, error: "forbidden" as const };
  }

  let slug = row.slug;
  if (params.slug !== undefined) {
    const claimed = await claimSlugForInstance(db, params, params.slug, now);
    if (!claimed.ok) return { ok: false as const, error: `slug_${claimed.error}` as const };
    slug = claimed.slug;
  }
  if (!slug) return { ok: false as const, error: "not_found" as const };

  const name = params.name ?? row.name;
  const lanHints =
    params.lanHints !== undefined
      ? normalizeLanHints(params.lanHints)
      : parseLanHints(row.lan_hints);
  await db
    .prepare(
      "UPDATE connect_servers SET name = ?, lan_hints = ?, updated_at = ? WHERE instance_id = ?",
    )
    .bind(name, JSON.stringify(lanHints), now, params.instanceId)
    .run();

  return {
    ok: true as const,
    server: {
      instanceId: params.instanceId,
      slug,
      connectUrl: connectOriginFor(slug, params.connectDomain),
      name,
      lanHints,
    },
  };
}

export async function disableConnectServer(
  db: D1Database,
  params: { instanceId: string; ownerAccountId?: string; now?: number },
) {
  const now = params.now ?? Date.now();
  const existing = await db
    .prepare("SELECT owner_account_id FROM connect_servers WHERE instance_id = ?")
    .bind(params.instanceId)
    .first<string>("owner_account_id");
  if (!existing) return { ok: true as const };
  if (params.ownerAccountId && existing !== params.ownerAccountId) {
    return { ok: false as const, error: "forbidden" as const };
  }
  await db.batch([
    db
      .prepare(
        "UPDATE connect_slugs SET instance_id = NULL, released_at = ?, released_by = ? WHERE instance_id = ?",
      )
      .bind(now, existing, params.instanceId),
    db.prepare("DELETE FROM connect_servers WHERE instance_id = ?").bind(params.instanceId),
  ]);
  return { ok: true as const };
}

export async function connectJwks(signingKey: string | undefined): Promise<ConnectPublicJwk[]> {
  if (!signingKey) return [];
  const parsed = await getParsedSigningKey(signingKey);
  return parsed ? [parsed.publicJwk] : [];
}

export async function issueTunnelTicket(
  db: D1Database,
  params: {
    instanceId: string;
    signingKey: string | undefined;
    hubOrigin: string;
    connectDomain: string;
    relayUrl: string;
    lanHints?: readonly string[];
    now?: number;
  },
) {
  if (!params.signingKey) return { ok: false as const, error: "connect_unconfigured" as const };
  const now = params.now ?? Date.now();
  const row = await db
    .prepare(
      `SELECT s.instance_id, s.owner_account_id, s.lan_hints, sl.slug, e.status, e.current_period_end
       FROM connect_servers s
       JOIN connect_slugs sl ON sl.instance_id = s.instance_id
       LEFT JOIN connect_entitlements e ON e.account_id = s.owner_account_id
       WHERE s.instance_id = ?`,
    )
    .bind(params.instanceId)
    .first<{
      instance_id: string;
      owner_account_id: string;
      lan_hints: string;
      slug: string;
      status: string | null;
      current_period_end: number | null;
    }>();
  if (!row) return { ok: false as const, error: "connect_not_enabled" as const };
  if (
    !isEntitlementActive(
      row.status ? { status: row.status, current_period_end: row.current_period_end } : null,
      now,
    )
  ) {
    return { ok: false as const, error: "subscription_required" as const };
  }
  if (params.lanHints !== undefined) {
    const normalizedHintsJson = JSON.stringify(normalizeLanHints(params.lanHints));
    if (normalizedHintsJson !== row.lan_hints) {
      await db
        .prepare("UPDATE connect_servers SET lan_hints = ?, updated_at = ? WHERE instance_id = ?")
        .bind(normalizedHintsJson, now, params.instanceId)
        .run();
    }
  }
  const connectOrigin = connectOriginFor(row.slug, params.connectDomain);
  const iat = Math.floor(now / 1000);
  const exp = Math.floor((now + CONNECT_TICKET_TTL_MS) / 1000);
  const parsedKey = await getParsedSigningKey(params.signingKey);
  const ticket = await signConnectToken(parsedKey ? parsedKey.privateJwk : params.signingKey, {
    typ: "aurral-connect-tunnel" as const,
    iss: params.hubOrigin,
    aud: "aurral-relay" as const,
    sub: row.instance_id,
    slug: row.slug,
    connectOrigin,
    iat,
    exp,
  });
  return {
    ok: true as const,
    ticket,
    expiresAt: exp * 1000,
    slug: row.slug,
    connectUrl: connectOrigin,
    relayUrl: params.relayUrl,
  };
}

export async function updateRelayStatus(
  db: D1Database,
  updates: readonly { instanceId: string; online: boolean }[],
  now = Date.now(),
) {
  if (!updates.length) return;
  await db.batch(
    updates.map((entry) =>
      db
        .prepare("UPDATE connect_servers SET online = ?, last_seen_at = ? WHERE instance_id = ?")
        .bind(entry.online ? 1 : 0, now, entry.instanceId),
    ),
  );
}

export function isAllowedPopupOrigin(raw: string): string | null {
  if (!raw || raw.length > 256) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    return null;
  }
  return url.origin;
}

function isLoopbackCallbackUrl(redirectUri: string): boolean {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return false;
  }
  const port = Number(url.port);
  return (
    url.protocol === "http:" &&
    url.hostname === "127.0.0.1" &&
    Number.isInteger(port) &&
    port >= 1024 &&
    port <= 65535 &&
    url.pathname === "/connect/callback" &&
    !url.search &&
    !url.hash &&
    !url.username &&
    !url.password
  );
}

export function isAllowedRedirectUri(
  clientId: ConnectClientId,
  redirectUri: string,
  appOrigin: string,
): boolean {
  const normalizedApp = appOrigin.replace(/\/+$/, "");
  if (redirectUri.startsWith("popup:") && (clientId === "web" || clientId === "hosted")) {
    return isAllowedPopupOrigin(redirectUri.slice(6)) !== null;
  }
  if (clientId === "hosted") return redirectUri === `${normalizedApp}/connect/callback`;
  if (clientId === "web") return false;
  if (clientId === "mobile") return redirectUri === "aurral://connect/callback";
  return redirectUri === "aurral://connect/callback" || isLoopbackCallbackUrl(redirectUri);
}

const randomToken = () => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

export async function createConnectAuthCode(
  db: D1Database,
  params: {
    accountId: string;
    clientId: ConnectClientId;
    redirectUri: string;
    codeChallenge: string;
    now?: number;
  },
) {
  const now = params.now ?? Date.now();
  const code = randomToken();
  const codeHash = await sha256Hex(code);
  const expiresAt = now + CONNECT_AUTH_CODE_MS;
  await db.batch([
    db.prepare("DELETE FROM connect_auth_codes WHERE expires_at <= ?").bind(now),
    db
      .prepare(
        "INSERT INTO connect_auth_codes (code_hash, account_id, client_id, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(
        codeHash,
        params.accountId,
        params.clientId,
        params.redirectUri,
        params.codeChallenge,
        expiresAt,
      ),
  ]);
  return { code, expiresAt };
}

export async function createConnectClientToken(
  db: D1Database,
  params: {
    accountId: string;
    clientId: ConnectClientId;
    now?: number;
  },
) {
  const now = params.now ?? Date.now();
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const expiresAt = now + CONNECT_CLIENT_TOKEN_MS;
  await db.batch([
    db.prepare("DELETE FROM connect_client_tokens WHERE expires_at <= ?").bind(now),
    db
      .prepare(
        "INSERT INTO connect_client_tokens (token_hash, account_id, client_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(tokenHash, params.accountId, params.clientId, now, expiresAt),
  ]);
  return { token, expiresAt, accountId: params.accountId };
}

export async function exchangeConnectAuthCode(
  db: D1Database,
  params: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
    now?: number;
  },
) {
  const now = params.now ?? Date.now();
  const codeHash = await sha256Hex(params.code);
  const row = await db
    .prepare(
      "SELECT account_id, client_id, redirect_uri, code_challenge, expires_at FROM connect_auth_codes WHERE code_hash = ?",
    )
    .bind(codeHash)
    .first<{
      account_id: string;
      client_id: ConnectClientId;
      redirect_uri: string;
      code_challenge: string;
      expires_at: number;
    }>();
  if (!row || row.expires_at <= now || row.redirect_uri !== params.redirectUri) {
    return null;
  }
  const expectedChallenge = await sha256Base64Url(params.codeVerifier);
  if (expectedChallenge !== row.code_challenge) return null;

  const consumed = await db
    .prepare("DELETE FROM connect_auth_codes WHERE code_hash = ? AND expires_at > ?")
    .bind(codeHash, now)
    .run();
  if (!consumed.meta.changes) return null;

  return createConnectClientToken(db, {
    accountId: row.account_id,
    clientId: row.client_id,
    now,
  });
}

export async function resolveConnectClientSession(
  db: D1Database,
  token: string,
  now = Date.now(),
): Promise<{ accountId: string; createdAt: number } | null> {
  const row = await db
    .prepare(
      "SELECT account_id, created_at FROM connect_client_tokens WHERE token_hash = ? AND expires_at > ?",
    )
    .bind(await sha256Hex(token), now)
    .first<{ account_id: string; created_at: number }>();
  return row ? { accountId: row.account_id, createdAt: row.created_at } : null;
}

export async function resolveConnectClientAccount(
  db: D1Database,
  token: string,
  now = Date.now(),
): Promise<string | null> {
  return (await resolveConnectClientSession(db, token, now))?.accountId ?? null;
}

export async function revokeConnectClientToken(db: D1Database, token: string) {
  await db
    .prepare("DELETE FROM connect_client_tokens WHERE token_hash = ?")
    .bind(await sha256Hex(token))
    .run();
}

const HOUSEHOLD_CAP_SQL = `SELECT account_id
       FROM links
       WHERE instance_id = ? AND account_id IS NOT NULL AND account_id != ?
       GROUP BY account_id
       ORDER BY MIN(linked_at) ASC, account_id ASC
       LIMIT ?`;

type DiscoveredServerRow = {
  instance_id: string;
  owner_account_id: string;
  name: string;
  lan_hints: string;
  online: number;
  last_seen_at: number | null;
  slug: string;
  owner_status: string | null;
  owner_period_end: number | null;
  user_name: string;
  linked_at: number;
};

function parseDiscoveredServerRecord(raw: unknown): DiscoveredServerRow | null {
  if (!isRecord(raw)) return null;
  const instanceId = strOrNull(raw, "instance_id");
  const ownerAccountId = strOrNull(raw, "owner_account_id");
  const name = strOrNull(raw, "name");
  const lanHints = strOrNull(raw, "lan_hints");
  const online = numOrNull(raw, "online");
  const slug = strOrNull(raw, "slug");
  const userName = strOrNull(raw, "user_name");
  const linkedAt = numOrNull(raw, "linked_at");
  if (
    !instanceId ||
    !ownerAccountId ||
    !name ||
    lanHints === null ||
    online === null ||
    !slug ||
    !userName ||
    linkedAt === null
  ) {
    return null;
  }
  return {
    instance_id: instanceId,
    owner_account_id: ownerAccountId,
    name,
    lan_hints: lanHints,
    online,
    last_seen_at: numOrNull(raw, "last_seen_at"),
    slug,
    owner_status: strOrNull(raw, "owner_status"),
    owner_period_end: numOrNull(raw, "owner_period_end"),
    user_name: userName,
    linked_at: linkedAt,
  };
}

function collectActiveDiscoveryCandidates(
  result: D1Result<unknown> | undefined,
  now: number,
): DiscoveredServerRow[] {
  const seen = new Set<string>();
  const candidates: DiscoveredServerRow[] = [];
  for (const raw of result?.results ?? []) {
    const row = parseDiscoveredServerRecord(raw);
    if (!row || seen.has(row.instance_id)) continue;
    seen.add(row.instance_id);
    const active = isEntitlementActive(
      row.owner_status
        ? { status: row.owner_status, current_period_end: row.owner_period_end }
        : null,
      now,
    );
    if (active) candidates.push(row);
  }
  return candidates;
}

async function resolveAllowedNonOwnerServers(
  db: D1Database,
  candidates: readonly DiscoveredServerRow[],
  accountId: string,
): Promise<Set<string>> {
  const nonOwners = candidates.filter((row) => row.owner_account_id !== accountId);
  const allowed = new Set<string>();
  if (nonOwners.length === 0) return allowed;
  const capResults = await db.batch<{ account_id: string }>(
    nonOwners.map((row) =>
      db
        .prepare(HOUSEHOLD_CAP_SQL)
        .bind(row.instance_id, row.owner_account_id, CONNECT_MAX_USERS_PER_SERVER - 1),
    ),
  );
  for (let index = 0; index < nonOwners.length; index += 1) {
    const candidate = nonOwners[index];
    const entries = capResults[index]?.results ?? [];
    if (candidate && entries.some((entry) => entry.account_id === accountId)) {
      allowed.add(candidate.instance_id);
    }
  }
  return allowed;
}

export async function discoverConnectServers(
  db: D1Database,
  params: { accountId: string; connectDomain: string; now?: number },
) {
  const now = params.now ?? Date.now();
  const [handleRes, entitlementRes, hasLinkRes, serversRes] = await db.batch([
    db.prepare("SELECT handle FROM handles WHERE account_id = ?").bind(params.accountId),
    db
      .prepare(
        "SELECT account_id, status, max_servers, current_period_end, trial_used_at, updated_at FROM connect_entitlements WHERE account_id = ?",
      )
      .bind(params.accountId),
    db.prepare("SELECT 1 AS ok FROM links WHERE account_id = ? LIMIT 1").bind(params.accountId),
    db
      .prepare(
        `SELECT s.instance_id, s.owner_account_id, s.name, s.lan_hints, s.online, s.last_seen_at,
                sl.slug, e.status AS owner_status, e.current_period_end AS owner_period_end,
                l.user_name, l.linked_at
         FROM links l
         JOIN connect_servers s ON s.instance_id = l.instance_id
         JOIN connect_slugs sl ON sl.instance_id = s.instance_id
         LEFT JOIN connect_entitlements e ON e.account_id = s.owner_account_id
         WHERE l.account_id = ?
         ORDER BY l.linked_at DESC`,
      )
      .bind(params.accountId),
  ]);

  const handle = batchString(handleRes, "handle");
  const entitlement = toEntitlementSummary(
    parseEntitlementRecord(firstBatchRecord(entitlementRes)),
    now,
  );
  const hasLinkedServers = (hasLinkRes?.results.length ?? 0) > 0;
  const activeCandidates = collectActiveDiscoveryCandidates(serversRes, now);
  const allowedNonOwners = await resolveAllowedNonOwnerServers(
    db,
    activeCandidates,
    params.accountId,
  );

  const servers = activeCandidates
    .filter(
      (row) => row.owner_account_id === params.accountId || allowedNonOwners.has(row.instance_id),
    )
    .map((row) => ({
      instanceId: row.instance_id,
      name: row.name,
      slug: row.slug,
      connectUrl: connectOriginFor(row.slug, params.connectDomain),
      lanHints: parseLanHints(row.lan_hints),
      localUserName: row.user_name,
      online: row.online === 1,
      lastSeenAt: row.last_seen_at,
      isOwner: row.owner_account_id === params.accountId,
    }));

  return {
    account: { id: params.accountId, handle },
    entitlement,
    hasLinkedServers,
    servers,
  };
}

type AssertionServerRow = {
  instance_id: string;
  owner_account_id: string;
  slug: string;
  owner_status: string | null;
  owner_period_end: number | null;
  within_cap: number;
};

function parseAssertionServerRecord(
  row: Record<string, unknown> | null,
): AssertionServerRow | null {
  if (!row) return null;
  const instanceId = strOrNull(row, "instance_id");
  const ownerAccountId = strOrNull(row, "owner_account_id");
  const slug = strOrNull(row, "slug");
  const withinCap = numOrNull(row, "within_cap");
  if (!instanceId || !ownerAccountId || !slug || withinCap === null) return null;
  return {
    instance_id: instanceId,
    owner_account_id: ownerAccountId,
    slug,
    owner_status: strOrNull(row, "owner_status"),
    owner_period_end: numOrNull(row, "owner_period_end"),
    within_cap: withinCap,
  };
}

function normalizeAuthTimeSeconds(authTimeMs: number | undefined): number | undefined {
  return authTimeMs !== undefined && Number.isFinite(authTimeMs) && authTimeMs > 0
    ? Math.floor(authTimeMs / 1000)
    : undefined;
}

export async function issueConnectAssertion(
  db: D1Database,
  params: {
    accountId: string;
    instanceId: string;
    signingKey: string | undefined;
    hubOrigin: string;
    connectDomain: string;
    authTimeMs?: number;
    now?: number;
  },
) {
  if (!params.signingKey) return { ok: false as const, error: "connect_unconfigured" as const };
  const now = params.now ?? Date.now();
  const [handleRes, serverRes] = await db.batch([
    db.prepare("SELECT handle FROM handles WHERE account_id = ?").bind(params.accountId),
    db
      .prepare(
        `SELECT s.instance_id, s.owner_account_id, sl.slug, e.status AS owner_status,
                e.current_period_end AS owner_period_end,
                (s.owner_account_id = ?1 OR ?1 IN (
                  SELECT l2.account_id
                  FROM links l2
                  WHERE l2.instance_id = ?2
                    AND l2.account_id IS NOT NULL
                    AND l2.account_id != s.owner_account_id
                  GROUP BY l2.account_id
                  ORDER BY MIN(l2.linked_at) ASC, l2.account_id ASC
                  LIMIT ?3
                )) AS within_cap
         FROM links l
         JOIN connect_servers s ON s.instance_id = l.instance_id
         JOIN connect_slugs sl ON sl.instance_id = s.instance_id
         LEFT JOIN connect_entitlements e ON e.account_id = s.owner_account_id
         WHERE l.account_id = ?1 AND l.instance_id = ?2
         LIMIT 1`,
      )
      .bind(params.accountId, params.instanceId, CONNECT_MAX_USERS_PER_SERVER - 1),
  ]);
  const handle = batchString(handleRes, "handle");
  const row = parseAssertionServerRecord(firstBatchRecord(serverRes));
  if (!handle) return { ok: false as const, error: "handle_required" as const };
  if (!row) return { ok: false as const, error: "server_not_linked" as const };
  const ownerEntitlement = row.owner_status
    ? { status: row.owner_status, current_period_end: row.owner_period_end }
    : null;
  if (!isEntitlementActive(ownerEntitlement, now)) {
    return { ok: false as const, error: "subscription_required" as const };
  }
  if (!row.within_cap) {
    return { ok: false as const, error: "server_user_limit_reached" as const };
  }

  const iat = Math.floor(now / 1000);
  const exp = Math.floor((now + CONNECT_ASSERTION_TTL_MS) / 1000);
  const authTime = normalizeAuthTimeSeconds(params.authTimeMs);
  const parsedKey = await getParsedSigningKey(params.signingKey);
  const token = await signConnectToken(parsedKey ? parsedKey.privateJwk : params.signingKey, {
    typ: "aurral-connect-auth" as const,
    iss: params.hubOrigin,
    aud: row.instance_id,
    sub: params.accountId,
    handle,
    jti: crypto.randomUUID(),
    iat,
    exp,
    ...(authTime !== undefined && { auth_time: authTime }),
  });
  return {
    ok: true as const,
    token,
    expiresAt: exp * 1000,
    connectUrl: connectOriginFor(row.slug, params.connectDomain),
  };
}
