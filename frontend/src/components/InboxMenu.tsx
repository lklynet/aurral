import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import {
  CalendarDays,
  Inbox,
  Music2,
  Newspaper,
  Puzzle,
  SlidersHorizontal,
  Sparkles,
  Check,
  Users,
  type IconComponent,
} from "./icons";
import { useFriendActions } from "./PlayerFriends";
import { parseResponse, type InferResponseType } from "hono/client";
import { inboxClient } from "../utils/api/clients/inbox.ts";
import { useAuth } from "../contexts/AuthContext.tsx";
import { useToast } from "../contexts/ToastContext";
import { useAfterPaint } from "../hooks/useAfterPaint.ts";
import TooltipButton from "./TooltipButton";
import { DotLoader } from "./DotLoader";
import { queryClient, queryKeys } from "../queryClient.ts";
import Tooltip from "./Tooltip";
import RelativeTime from "./RelativeTime";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { getApiErrorText } from "../utils/api/errors.ts";
import { asApiError } from "../utils/api/core.ts";

type InboxListResponse = InferResponseType<typeof inboxClient.$get, 200>;
type InboxListItem = NonNullable<InboxListResponse["items"][number]> & { id: string };

const ITEM_ICONS: Partial<Record<string, IconComponent>> = {
  release: Music2,
  show: CalendarDays,
  news: Newspaper,
  recommendedNews: Newspaper,
  discovery: Sparkles,
  friend: Users,
  pluginUpdate: Puzzle,
};

const isExternalHref = (href: string | null | undefined) =>
  /^https?:\/\//i.test(String(href || ""));

const getInboxSubtitle = (item: InboxListItem) => {
  const metadata = item.metadata;
  if (item.kind === "release") {
    return ["New release", metadata.artistName].filter(Boolean).join(" · ");
  }
  if (item.kind === "discovery")
    return ["New artist discovery", item.subtitle].filter(Boolean).join(" · ");
  if (item.kind === "show") return ["Upcoming show", item.subtitle].filter(Boolean).join(" · ");
  if (item.kind === "news")
    return ["Library artist news", item.subtitle].filter(Boolean).join(" · ");
  if (item.kind === "recommendedNews")
    return ["Recommended artist news", item.subtitle].filter(Boolean).join(" · ");
  if (item.kind === "pluginUpdate")
    return ["Plugin update", item.subtitle].filter(Boolean).join(" · ");
  return item.subtitle;
};

const FILTER_OPTIONS = [
  { value: "all", label: "All notifications" },
  { value: "release", label: "Releases" },
  { value: "show", label: "Shows" },
  { value: "news", label: "Library artist news" },
  { value: "recommendedNews", label: "Recommended artist news" },
  { value: "discovery", label: "Discoveries" },
  { value: "friend", label: "Friend requests" },
  { value: "pluginUpdate", label: "Plugin updates" },
] as const;

function FriendRequestActions({ handle }: { handle: string }) {
  const { add, remove, busy } = useFriendActions();
  return (
    <>
      <button
        type="button"
        className="btn btn-primary btn-sm"
        disabled={busy}
        onClick={() => add.mutate(handle)}
      >
        Accept
      </button>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        disabled={busy}
        onClick={() => remove.mutate({ handle, done: `Declined @${handle}.` })}
      >
        Decline
      </button>
    </>
  );
}

function extractFriendMetadata(item: InboxListItem) {
  if (item.kind !== "friend") return { friendAt: null, requester: null };
  const friendAt = typeof item.metadata.at === "number" ? item.metadata.at : null;
  const requester =
    item.metadata.request === true && typeof item.metadata.handle === "string"
      ? item.metadata.handle
      : null;
  return { friendAt, requester };
}

function parseInboxItemMeta(item: InboxListItem) {
  const baseSubtitle = getInboxSubtitle(item);
  const subtitle =
    item.kind === "show" && Number(item.expiresAt) <= Date.now()
      ? [baseSubtitle, "Passed"].filter(Boolean).join(" · ")
      : baseSubtitle;
  const artistNameForLink = String(
    item.metadata.artistName || (item.kind === "discovery" ? item.title : ""),
  ).trim();
  const releaseDateValue = item.kind === "release" ? item.metadata.releaseDate : null;
  const releaseDate =
    typeof releaseDateValue === "string" || typeof releaseDateValue === "number"
      ? releaseDateValue
      : null;
  return { subtitle, artistNameForLink, releaseDate, ...extractFriendMetadata(item) };
}

function InboxItemLink({
  item,
  artistNameForLink,
  onOpen,
  children,
}: {
  item: InboxListItem;
  artistNameForLink: string;
  onOpen: (item: InboxListItem) => void;
  children: ReactNode;
}) {
  if (!item.href) {
    return (
      <button type="button" className="app-inbox-menu__item-link" onClick={() => onOpen(item)}>
        {children}
      </button>
    );
  }
  if (isExternalHref(item.href)) {
    return (
      <a
        href={item.href}
        target="_blank"
        rel="noopener noreferrer"
        className="app-inbox-menu__item-link"
        onClick={() => onOpen(item)}
      >
        {children}
      </a>
    );
  }
  return (
    <Link
      to={item.href}
      state={artistNameForLink ? { artistName: artistNameForLink } : undefined}
      className="app-inbox-menu__item-link"
      onClick={() => onOpen(item)}
    >
      {children}
    </Link>
  );
}

function InboxItem({
  item,
  onRemove,
  onOpen,
  pendingAction,
}: {
  item: InboxListItem;
  onRemove: (item: InboxListItem) => void;
  onOpen: (item: InboxListItem) => void;
  pendingAction?: string;
}) {
  const Icon = ITEM_ICONS[item.kind] || Inbox;
  const { subtitle, artistNameForLink, releaseDate, friendAt, requester } =
    parseInboxItemMeta(item);
  const isPending = Boolean(pendingAction);
  const content = (
    <>
      <span className="app-inbox-menu__item-icon" aria-hidden="true">
        <Icon />
      </span>
      <span className="app-inbox-menu__item-copy">
        <span className="app-inbox-menu__item-title-row">
          <span className="app-inbox-menu__item-title">{item.title}</span>
        </span>
        {subtitle ? (
          <span className="app-inbox-menu__item-subtitle">
            {subtitle}
            {releaseDate ? (
              <>
                {" · "}
                <RelativeTime value={releaseDate} unit="day" />
              </>
            ) : null}
            {friendAt ? (
              <>
                {" · "}
                <RelativeTime value={friendAt} />
              </>
            ) : null}
          </span>
        ) : null}
      </span>
    </>
  );

  return (
    <li className={`app-inbox-menu__item${item.isRead ? " is-read" : " is-unread"}`}>
      <InboxItemLink item={item} artistNameForLink={artistNameForLink} onOpen={onOpen}>
        {content}
      </InboxItemLink>
      <span className="app-inbox-menu__item-actions">
        {requester ? <FriendRequestActions handle={requester} /> : null}
        <Tooltip content="Remove from inbox">
          <button
            type="button"
            className="app-inbox-menu__item-action"
            aria-label={`Remove ${item.title} from Inbox`}
            disabled={isPending}
            onClick={() => onRemove(item)}
          >
            <Check aria-hidden="true" />
          </button>
        </Tooltip>
      </span>
    </li>
  );
}

function InboxBody({
  loading,
  totalCount,
  visibleItems,
  selectedFilterLabel,
  pendingActions,
  onRemove,
  onOpen,
}: {
  loading: boolean;
  totalCount: number;
  visibleItems: InboxListItem[];
  selectedFilterLabel: string;
  pendingActions: Record<string, string>;
  onRemove: (item: InboxListItem) => void;
  onOpen: (item: InboxListItem) => void;
}) {
  if (loading) {
    return (
      <div className="app-inbox-menu__empty">
        <DotLoader size="sm" label={null} /> Loading…
      </div>
    );
  }
  if (totalCount === 0) {
    return <div className="app-inbox-menu__empty">No notifications.</div>;
  }
  if (visibleItems.length === 0) {
    return <div className="app-inbox-menu__empty">No {selectedFilterLabel.toLowerCase()} yet</div>;
  }
  return (
    <ul className="app-inbox-menu__list">
      {visibleItems.map((item) => (
        <InboxItem
          key={item.id}
          item={item}
          onRemove={onRemove}
          onOpen={onOpen}
          pendingAction={pendingActions[`${item.id}:dismiss`]}
        />
      ))}
    </ul>
  );
}

function InboxMenuDropdown({
  filter,
  filterOpen,
  filterOptions,
  unreadCount,
  loading,
  itemsCount,
  visibleItems,
  selectedFilterLabel,
  pendingActions,
  onToggleFilter,
  onSelectFilter,
  onReadAll,
  onRemove,
  onOpen,
}: {
  filter: string;
  filterOpen: boolean;
  filterOptions: readonly (typeof FILTER_OPTIONS)[number][];
  unreadCount: number;
  loading: boolean;
  itemsCount: number;
  visibleItems: InboxListItem[];
  selectedFilterLabel: string;
  pendingActions: Record<string, string>;
  onToggleFilter: () => void;
  onSelectFilter: (value: string) => void;
  onReadAll: () => void;
  onRemove: (item: InboxListItem) => void;
  onOpen: (item: InboxListItem) => void;
}) {
  return (
    <div
      id="inbox-notifications"
      className="app-inbox-menu__dropdown"
      aria-label="Inbox notifications"
    >
      <div className="app-inbox-menu__header">
        <span>Inbox</span>
        <span className="app-inbox-menu__header-actions">
          <TooltipButton
            label="Filter inbox"
            className={`app-inbox-menu__header-action${filter !== "all" ? " is-active" : ""}`}
            aria-label="Filter inbox"
            aria-haspopup="menu"
            aria-expanded={filterOpen}
            onClick={onToggleFilter}
          >
            <SlidersHorizontal aria-hidden="true" />
          </TooltipButton>
          {unreadCount > 0 ? (
            <button type="button" className="app-inbox-menu__read-all" onClick={onReadAll}>
              Mark all as read
            </button>
          ) : null}
        </span>
        {filterOpen ? (
          <div
            className="app-inbox-menu__filter-popover"
            role="menu"
            aria-label="Filter inbox notifications"
          >
            {filterOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                role="menuitemradio"
                aria-checked={filter === option.value}
                className={`app-inbox-menu__filter-option${filter === option.value ? " is-active" : ""}`}
                onClick={() => onSelectFilter(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <InboxBody
        loading={loading}
        totalCount={itemsCount}
        visibleItems={visibleItems}
        selectedFilterLabel={selectedFilterLabel}
        pendingActions={pendingActions}
        onRemove={onRemove}
        onOpen={onOpen}
      />
    </div>
  );
}

function resolvePositiveUserId(id: string | number | null | undefined) {
  if (id == null) return null;
  const numeric = Number(id);
  return Number.isInteger(numeric) && numeric > 0 ? id : null;
}

function useInboxEnabled(initialValue: boolean | undefined) {
  const [inboxEnabled, setInboxEnabled] = useState(initialValue !== false);
  const [prevInitialValue, setPrevInitialValue] = useState(initialValue);
  if (prevInitialValue !== initialValue) {
    setPrevInitialValue(initialValue);
    setInboxEnabled(initialValue !== false);
  }
  useEffect(() => {
    const handleSettingsUpdated = (event: Event) => {
      const detail: unknown = event instanceof CustomEvent ? event.detail : null;
      if (isRecord(detail) && typeof detail.inboxEnabled === "boolean") {
        setInboxEnabled(detail.inboxEnabled);
      }
    };
    window.addEventListener("aurral:settings-updated", handleSettingsUpdated);
    return () => window.removeEventListener("aurral:settings-updated", handleSettingsUpdated);
  }, []);
  return inboxEnabled;
}

function useInboxMenuDismiss(
  open: boolean,
  menuRef: RefObject<HTMLDivElement | null>,
  triggerRef: RefObject<HTMLButtonElement | null>,
  onClose: () => void,
) {
  useEffect(() => {
    if (!open) return undefined;
    const handleOutsideClick = (event: MouseEvent) => {
      if (
        menuRef.current &&
        !menuRef.current.contains(event.target instanceof Node ? event.target : null)
      ) {
        onClose();
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", handleOutsideClick);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handleOutsideClick);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [menuRef, onClose, open, triggerRef]);
}

function useInboxData(userId: string | number | null, enabled: boolean) {
  const queryKey = queryKeys.inbox(userId);
  const inboxQuery = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      parseResponse(inboxClient.$get({ query: { limit: "50" } }, { init: { signal } })),
    enabled: enabled && userId != null,
    refetchInterval: 60 * 1000,
    staleTime: 30 * 1000,
  });
  const items = (inboxQuery.data?.items ?? []).filter(
    (item): item is InboxListItem => item !== null && item.id !== null,
  );
  const unreadCount = Number(inboxQuery.data?.unreadCount || 0);
  const loading =
    inboxQuery.isPending || (inboxQuery.data?.refreshing === true && items.length === 0);
  const itemMutation = useMutation({
    mutationFn: ({ id, action }: { id: string; action: string }) =>
      parseResponse(
        inboxClient[":id"].$patch({ param: { id: encodeURIComponent(id) }, json: { action } }),
      ),
    onMutate: async ({ id, action }: { id: string; action: string }) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<InboxListResponse>(queryKey);
      queryClient.setQueryData<InboxListResponse>(queryKey, (current) => {
        if (!current) return current;
        const item = current.items.find((entry) => entry?.id === id);
        if (!item) return current;
        if (action === "dismiss") {
          return {
            ...current,
            items: current.items.filter((entry) => entry?.id !== id),
            unreadCount: Math.max(0, Number(current.unreadCount || 0) - (item.isRead ? 0 : 1)),
          };
        }
        return {
          ...current,
          items: current.items.map((entry) =>
            entry?.id === id ? { ...entry, isRead: true } : entry,
          ),
          unreadCount: Math.max(0, Number(current.unreadCount || 0) - (item.isRead ? 0 : 1)),
        };
      });
      return { previous };
    },
    onError: (_error, _variables, context) => {
      if (context?.previous !== undefined) {
        queryClient.setQueryData(queryKey, context.previous);
      }
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });
  const readAllMutation = useMutation({
    mutationFn: () => parseResponse(inboxClient["read-all"].$post()),
    onSuccess: () => queryClient.invalidateQueries({ queryKey }),
  });
  return {
    items,
    unreadCount,
    loading,
    refetch: inboxQuery.refetch,
    itemMutation,
    readAllMutation,
  };
}

function resolveInboxFilterView(items: InboxListItem[], filter: string, canManageServer: boolean) {
  const filterOptions = canManageServer
    ? FILTER_OPTIONS
    : FILTER_OPTIONS.filter((option) => option.value !== "pluginUpdate");
  const visibleItems = filter === "all" ? items : items.filter((item) => item.kind === filter);
  const selectedFilter =
    filterOptions.find((option) => option.value === filter) || filterOptions[0];
  return { filterOptions, visibleItems, selectedFilterLabel: selectedFilter.label };
}

function InboxMenu() {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("all");
  const [filterOpen, setFilterOpen] = useState(false);
  const [pendingActions, setPendingActions] = useState<Record<string, string>>({});
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { user, bootstrap, hasPermission } = useAuth();
  const canManageServer = hasPermission("accessSettings");
  const inboxEnabled = useInboxEnabled(bootstrap?.inboxEnabled);
  const { showError } = useToast();

  const afterPaint = useAfterPaint();
  const userId = resolvePositiveUserId(user?.id);
  const { items, unreadCount, loading, refetch, itemMutation, readAllMutation } = useInboxData(
    userId,
    (afterPaint || open) && inboxEnabled,
  );

  const closeAll = useCallback(() => {
    setFilterOpen(false);
    setOpen(false);
  }, []);
  useInboxMenuDismiss(open, menuRef, triggerRef, closeAll);

  const handleOpen = (item: InboxListItem) => {
    if (!item.isRead) {
      void itemMutation.mutateAsync({ id: item.id, action: "read" }).catch((error: unknown) => {
        showError(
          getApiErrorText(error, "error") ||
            asApiError(error)?.message ||
            `Failed to read ${item.title}`,
        );
      });
    }
    if (item.href) setOpen(false);
  };

  const handleRemove = async (item: InboxListItem) => {
    const actionKey = `${item.id}:dismiss`;
    setPendingActions((current) => ({ ...current, [actionKey]: "dismiss" }));
    try {
      await itemMutation.mutateAsync({ id: item.id, action: "dismiss" });
    } catch (error) {
      showError(getApiErrorMessage(error, `Failed to update ${item.title}`));
    } finally {
      setPendingActions((current) => {
        const next = { ...current };
        delete next[actionKey];
        return next;
      });
    }
  };

  const handleReadAll = async () => {
    try {
      await readAllMutation.mutateAsync();
    } catch (error) {
      showError(getApiErrorMessage(error, "Failed to mark Inbox items as read"));
      return;
    }
  };

  if (!inboxEnabled || userId == null) return null;

  const { filterOptions, visibleItems, selectedFilterLabel } = resolveInboxFilterView(
    items,
    filter,
    canManageServer,
  );

  return (
    <div ref={menuRef} className="app-inbox-menu">
      <TooltipButton
        ref={triggerRef}
        label={unreadCount ? "Inbox, unread notifications" : "Inbox"}
        className={`app-header-link app-inbox-menu__trigger${open ? " is-open" : ""}${unreadCount > 0 ? " has-unread" : ""}`}
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls="inbox-notifications"
        onClick={() => {
          setOpen((current) => !current);
          if (!open) void refetch();
        }}
      >
        <Inbox aria-hidden="true" />
      </TooltipButton>

      {open ? (
        <InboxMenuDropdown
          filter={filter}
          filterOpen={filterOpen}
          filterOptions={filterOptions}
          unreadCount={unreadCount}
          loading={loading}
          itemsCount={items.length}
          visibleItems={visibleItems}
          selectedFilterLabel={selectedFilterLabel}
          pendingActions={pendingActions}
          onToggleFilter={() => setFilterOpen((current) => !current)}
          onSelectFilter={(value) => {
            setFilter(value);
            setFilterOpen(false);
          }}
          onReadAll={handleReadAll}
          onRemove={handleRemove}
          onOpen={handleOpen}
        />
      ) : null}
    </div>
  );
}

export default InboxMenu;
