import { useState, type ReactNode } from "react";
import { Minus, Library, MoreVertical, Heart, type IconComponent } from "./icons";
import { useCatalogFavorite } from "../hooks/useCatalogFavorites";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import type { ArtistMatchFields } from "../../../lib/artistMatch.ts";
import { LibraryItemMenu } from "./LibraryItemMenu";
import TooltipButton from "./TooltipButton";
import Tooltip from "./Tooltip";
import RouteLink from "./RouteLink";
import { DotLoader } from "./DotLoader";

type FeedbackAction = "more_like_this" | "less_like_this" | "block_artist";
type ArtistMenuArtist = ArtistMatchFields & { navigateTo?: string | null };
type LibraryLink = { to: string; state?: unknown };
type FeedbackItemDef = {
  id: "favorite" | "less_like_this";
  icon: IconComponent;
  disabled?: boolean;
};

interface ArtistContextMenuProps {
  artist?: ArtistMenuArtist | null;
  artistName?: string | null;
  isInLibrary?: boolean;
  getLibraryLink?: (artist: ArtistMenuArtist | null | undefined) => LibraryLink | null;
  onFeedback?: (
    artist: ArtistMenuArtist | null | undefined,
    action: FeedbackAction,
    options: { isSelected: boolean },
  ) => unknown;
  feedbackUsed?: Partial<Record<FeedbackAction, boolean>>;
  className?: string;
  buttonClassName?: string;
  menuLayout?: "text" | "inline";
}

type BuiltFeedbackItem = FeedbackItemDef & {
  label: string;
  selected: boolean;
  onSelect: () => unknown;
};

function useArtistActions(
  artist: ArtistMenuArtist | null | undefined,
  name: string,
  selected: boolean,
  onFeedback: ArtistContextMenuProps["onFeedback"],
) {
  const { navigateTo, mbid, foreignArtistId, id: recordId } = artist ?? {};
  const id = String(navigateTo || mbid || foreignArtistId || recordId || "");
  const item = UUID_REGEX.test(id) ? { kind: "artist" as const, id, name } : null;
  const favorite = useCatalogFavorite(item);
  const actions: BuiltFeedbackItem[] = [];
  if (item)
    actions.push({
      id: "favorite",
      icon: Heart,
      label: favorite.active ? "Remove from favorites" : "Favorite",
      selected: favorite.active,
      disabled: favorite.pending,
      onSelect: favorite.toggle,
    });
  if (onFeedback)
    actions.push({
      id: "less_like_this",
      icon: Minus,
      label: selected ? "Recommend again" : "Don’t recommend",
      selected,
      onSelect: () => onFeedback(artist, "less_like_this", { isSelected: selected }),
    });
  return actions;
}

function InlineArtistContextMenu({
  className,
  libraryLink,
  feedbackItems,
}: {
  className: string;
  libraryLink: LibraryLink | null;
  feedbackItems: BuiltFeedbackItem[];
}) {
  const [pendingAction, setPendingAction] = useState<BuiltFeedbackItem["id"] | null>(null);
  const runFeedback = async (item: BuiltFeedbackItem) => {
    if (pendingAction) return;
    setPendingAction(item.id);
    try {
      await item.onSelect();
    } finally {
      setPendingAction(null);
    }
  };
  return (
    <div
      className={`${className} artist-context-menu--inline`}
      onClick={(event) => event.stopPropagation()}
    >
      {libraryLink ? (
        <Tooltip content="Open in library">
          <RouteLink
            to={libraryLink.to}
            state={libraryLink.state}
            aria-label="Open in library"
            className="btn btn-icon-square artist-context-menu__inline-action is-selected"
          >
            <Library className="artist-icon-sm" />
          </RouteLink>
        </Tooltip>
      ) : null}
      {feedbackItems.map((item) => {
        const Icon = item.icon;
        return (
          <TooltipButton
            key={item.id}
            label={item.label}
            onClick={() => runFeedback(item)}
            disabled={item.disabled || Boolean(pendingAction)}
            aria-pressed={item.selected}
            className={`btn btn-icon-square artist-context-menu__inline-action${item.selected ? " is-selected" : ""}`}
          >
            {pendingAction === item.id ? (
              <DotLoader size="sm" label={null} />
            ) : (
              <Icon className="artist-icon-sm" />
            )}
          </TooltipButton>
        );
      })}
    </div>
  );
}

const ARTIST_MENU_DEFAULTS = {
  isInLibrary: false,
  feedbackUsed: {} as Partial<Record<FeedbackAction, boolean>>,
  className: "",
  buttonClassName: "btn btn-icon-square artist-context-menu__trigger",
  menuLayout: "text" as "text" | "inline",
};

function resolveArtistLabel(
  artistName: string | null | undefined,
  artist: ArtistMenuArtist | null | undefined,
) {
  return artistName || artist?.name || artist?.artistName || "artist";
}

export function ArtistContextMenu<A extends ArtistMenuArtist>(
  props: Omit<ArtistContextMenuProps, "artist" | "getLibraryLink" | "onFeedback"> & {
    artist: A;
    getLibraryLink?: (artist: A) => LibraryLink | null;
    onFeedback?: (artist: A, action: FeedbackAction, options: { isSelected: boolean }) => unknown;
  },
): ReactNode;
export function ArtistContextMenu(props: ArtistContextMenuProps): ReactNode;
export function ArtistContextMenu(rawProps: ArtistContextMenuProps) {
  const {
    artist,
    artistName,
    isInLibrary,
    getLibraryLink,
    onFeedback,
    feedbackUsed,
    className,
    buttonClassName,
    menuLayout,
  } = { ...ARTIST_MENU_DEFAULTS, ...rawProps };
  const labelName = resolveArtistLabel(artistName, artist);
  const libraryLink = isInLibrary ? getLibraryLink?.(artist) || null : null;
  const feedbackItems = useArtistActions(
    artist,
    labelName,
    !!feedbackUsed.less_like_this,
    onFeedback,
  );
  const libraryItems = libraryLink
    ? [
        {
          id: "open-library",
          label: "Open in library",
          icon: Library,
          to: libraryLink.to,
          state: libraryLink.state,
        },
      ]
    : [];

  if (!libraryLink && !feedbackItems.length) return null;

  if (menuLayout === "inline") {
    return (
      <InlineArtistContextMenu
        className={className}
        libraryLink={libraryLink}
        feedbackItems={feedbackItems}
      />
    );
  }

  return (
    <div className={className} onClick={(event) => event.stopPropagation()}>
      <LibraryItemMenu
        label={labelName}
        menuLabel={`Artist options for ${labelName}`}
        triggerLabel={`Artist options for ${labelName}`}
        triggerClassName={buttonClassName}
        triggerIcon={<MoreVertical className="artist-icon-sm" aria-hidden="true" />}
        items={[...libraryItems, ...feedbackItems]}
      />
    </div>
  );
}
