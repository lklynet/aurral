import { useEffect, useRef, useState } from "react";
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
  const metadata = item.metadata || {};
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
  const subtitle =
    item.kind === "show" && Number(item.expiresAt) <= Date.now()
      ? [getInboxSubtitle(item), "Passed"].filter(Boolean).join(" · ")
      : getInboxSubtitle(item);
  const artistNameForLink = String(
    item.metadata?.artistName || (item.kind === "discovery" ? item.title : ""),
  ).trim();
  const isPending = Boolean(pendingAction);
  const releaseDateValue = item.kind === "release" ? item.metadata?.releaseDate : null;
  const releaseDate =
    typeof releaseDateValue === "string" || typeof releaseDateValue === "number"
      ? releaseDateValue
      : null;
  const friendAt =
    item.kind === "friend" && typeof item.metadata?.at === "number" ? item.metadata.at : null;
  const requester =
    item.kind === "friend" &&
    item.metadata?.request === true &&
    typeof item.metadata.handle === "string"
      ? item.metadata.handle
      : null;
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
      {item.href ? (
        isExternalHref(item.href) ? (
          <a
            href={item.href}
            target="_blank"
            rel="noopener noreferrer"
            className="app-inbox-menu__item-link"
            onClick={() => onOpen(item)}
          >
            {content}
          </a>
        ) : (
          <Link
            to={item.href}
            state={artistNameForLink ? { artistName: artistNameForLink } : undefined}
            className="app-inbox-menu__item-link"
            onClick={() => onOpen(item)}
          >
            {content}
          </Link>
        )
      ) : (
        <button type="button" className="app-inbox-menu__item-link" onClick={() => onOpen(item)}>
          {content}
        </button>
      )}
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

function InboxMenu() {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("all");
  const [filterOpen, setFilterOpen] = useState(false);
  const [pendingActions, setPendingActions] = useState<Record<string, string>>({});
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { user, bootstrap, hasPermission } = useAuth();
  const canManageServer = hasPermission("accessSettings");
  const filterOptions = canManageServer
    ? FILTER_OPTIONS
    : FILTER_OPTIONS.filter((option) => option.value !== "pluginUpdate");
  const [inboxEnabled, setInboxEnabled] = useState(true);
  const { showError } = useToast();

  useEffect(() => {
    setInboxEnabled(bootstrap?.inboxEnabled !== false);
  }, [bootstrap?.inboxEnabled]);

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

  const afterPaint = useAfterPaint();
  const userId = Number.isInteger(Number(user?.id)) && Number(user!.id) > 0 ? user!.id : null;
  const queryKey = queryKeys.inbox(userId);
  const inboxQuery = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      parseResponse(inboxClient.$get({ query: { limit: "50" } }, { init: { signal } })),
    enabled: (afterPaint || open) && inboxEnabled && userId != null,
    refetchInterval: 60 * 1000,
    staleTime: 30 * 1000,
  });
  const items = (inboxQuery.data?.items ?? []).filter(
    (item): item is InboxListItem => item !== null && item.id !== null,
  );
  const unreadCount = Number(inboxQuery.data?.unreadCount || 0);
  const serverRefreshing = inboxQuery.data?.refreshing === true;
  const loadInbox = () => inboxQuery.refetch();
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

  useEffect(() => {
    if (!open) return undefined;
    const handleOutsideClick = (event: MouseEvent) => {
      if (
        menuRef.current &&
        !menuRef.current.contains(event.target instanceof Node ? event.target : null)
      ) {
        setOpen(false);
        setFilterOpen(false);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setFilterOpen(false);
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", handleOutsideClick);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handleOutsideClick);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [open]);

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

  const visibleItems = filter === "all" ? items : items.filter((item) => item.kind === filter);
  const selectedFilter =
    filterOptions.find((option) => option.value === filter) || filterOptions[0];

  if (!inboxEnabled || !Number.isInteger(Number(user?.id)) || Number(user!.id) <= 0) return null;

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
          if (!open) void loadInbox();
        }}
      >
        <Inbox aria-hidden="true" />
      </TooltipButton>

      {open ? (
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
                onClick={() => setFilterOpen((current) => !current)}
              >
                <SlidersHorizontal aria-hidden="true" />
              </TooltipButton>
              {unreadCount > 0 ? (
                <button type="button" className="app-inbox-menu__read-all" onClick={handleReadAll}>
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
                    onClick={() => {
                      setFilter(option.value);
                      setFilterOpen(false);
                    }}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
          {inboxQuery.isPending || (serverRefreshing && items.length === 0) ? (
            <div className="app-inbox-menu__empty">
              <DotLoader size="sm" label={null} /> Loading…
            </div>
          ) : items.length === 0 ? (
            <div className="app-inbox-menu__empty">No notifications.</div>
          ) : visibleItems.length === 0 ? (
            <div className="app-inbox-menu__empty">No {selectedFilter.label.toLowerCase()} yet</div>
          ) : (
            <ul className="app-inbox-menu__list">
              {visibleItems.map((item) => {
                const pendingAction = pendingActions[`${item.id}:dismiss`];
                return (
                  <InboxItem
                    key={item.id}
                    item={item}
                    onRemove={handleRemove}
                    onOpen={handleOpen}
                    pendingAction={pendingAction}
                  />
                );
              })}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}

export default InboxMenu;
