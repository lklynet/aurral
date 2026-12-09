import { useState, type ReactNode } from "react";
import { Ban, Library, MoreVertical, ThumbsDown, ThumbsUp, type IconComponent } from "./icons";
import { getDiscoveryFeedbackLabel } from "../utils/discoveryFeedback";
import { LibraryItemMenu } from "./LibraryItemMenu";
import TooltipButton from "./TooltipButton";
import Tooltip from "./Tooltip";
import RouteLink from "./RouteLink";
import { DotLoader } from "./DotLoader";

type FeedbackAction = "more_like_this" | "less_like_this" | "block_artist";
type ArtistMenuArtist = { name?: string | null; artistName?: string | null };
type LibraryLink = { to: string; state?: unknown };
type FeedbackItemDef = { id: FeedbackAction; icon: IconComponent; danger?: boolean };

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

const FEEDBACK_ITEMS: FeedbackItemDef[] = [
  { id: "more_like_this", icon: ThumbsUp },
  { id: "less_like_this", icon: ThumbsDown },
  { id: "block_artist", icon: Ban, danger: true },
];

type BuiltFeedbackItem = FeedbackItemDef & {
  label: string;
  selected: boolean;
  onSelect: () => unknown;
};

function buildFeedbackItems(
  artist: ArtistMenuArtist | null | undefined,
  feedbackUsed: Partial<Record<FeedbackAction, boolean>>,
  onFeedback?: ArtistContextMenuProps["onFeedback"],
): BuiltFeedbackItem[] {
  if (!onFeedback) return [];
  return FEEDBACK_ITEMS.map((item) => ({
    ...item,
    label:
      item.id === "block_artist" && feedbackUsed.block_artist
        ? "Unblock artist"
        : getDiscoveryFeedbackLabel(item.id),
    selected: Boolean(feedbackUsed[item.id]),
    onSelect: () => onFeedback(artist, item.id, { isSelected: Boolean(feedbackUsed[item.id]) }),
  }));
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
  const [pendingAction, setPendingAction] = useState<FeedbackAction | null>(null);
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
            disabled={Boolean(pendingAction)}
            aria-pressed={item.selected}
            className={`btn btn-icon-square artist-context-menu__inline-action${item.danger ? " artist-context-menu__inline-action--danger" : ""}${item.selected ? " is-selected" : ""}`}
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
  const feedbackItems = buildFeedbackItems(artist, feedbackUsed, onFeedback);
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

  if (!libraryLink && !onFeedback) return null;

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
