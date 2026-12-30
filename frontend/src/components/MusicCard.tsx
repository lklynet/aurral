import "./MusicCard.css";
import type { ComponentProps, FocusEvent, PointerEvent, ReactNode } from "react";
import { useTouchControls } from "../hooks/useMediaQuery";
import type { FavoriteControl } from "./FavoriteButton";
import { MusicItemMenu, type MusicMenu } from "./MusicItemMenu";
import { CatalogPlaybackButton } from "./CatalogPlaybackButton";
import { playbackAction, type PlaybackControl } from "./playbackAction";
import { OptionalLink } from "./RouteLink";
import Tooltip from "./Tooltip";
import { playlistDragProps } from "../utils/playlistDrag.ts";

export type MusicLink = ComponentProps<typeof OptionalLink>["link"];

const triggerTint = (card: HTMLElement) => {
  void import("../utils/imageColors.ts").then(({ tintCardElement }) => tintCardElement(card));
};

const artworkHoverTint = {
  onPointerEnter: (event: PointerEvent<HTMLElement>) => {
    if (event.pointerType !== "touch") triggerTint(event.currentTarget);
  },
  onFocus: (event: FocusEvent<HTMLElement>) => triggerTint(event.currentTarget),
};

function CardTitle({
  name,
  link,
  detail,
  play,
}: {
  name: string;
  link: MusicLink;
  detail: ReactNode;
  play?: PlaybackControl | null;
}) {
  const text = (
    <Tooltip
      content={typeof detail === "string" ? name + " · " + detail : name}
      placement="top"
      delay={500}
    >
      <span>{name}</span>
    </Tooltip>
  );
  if (play) {
    return (
      <button
        type="button"
        className="music-card__name card-link"
        onClick={play.toggle}
        disabled={play.loading}
        aria-label={`${playbackAction(play).label} ${name}`}
      >
        {text}
      </button>
    );
  }
  return (
    <OptionalLink link={link} className="music-card__name card-link" aria-label={`Open ${name}`}>
      {text}
    </OptionalLink>
  );
}

type MusicCardProps = {
  kind: "artist" | "album" | "playlist" | "track";
  name: string;
  link: MusicLink;
  artwork: ReactNode;
  playback?: PlaybackControl | null;
  favorite?: FavoriteControl | null;
  menu?: MusicMenu;
  detail?: ReactNode;
  trailing?: ReactNode;
  status?: ReactNode;
  badge?: ReactNode;
  row?: boolean;
  featured?: boolean;
};

function useCardPlayback({ kind, playback, row, featured }: MusicCardProps) {
  const touch = useTouchControls();
  if (featured) return { button: playback, showLabel: true };
  if (touch) return { menu: playback, title: kind === "track" ? playback : null };
  return { button: playback, showLabel: !row && playback?.previewOnly };
}

function cardClass({ kind, row, featured, playback }: MusicCardProps) {
  return [
    `music-card music-card--${kind}`,
    row ? "music-card--row" : "",
    featured ? "music-card--featured" : "",
    row && kind === "track" && playback?.previewOnly ? "is-preview" : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export function MusicCard(props: MusicCardProps) {
  const { kind, name, link, artwork, favorite, menu, detail, status, badge, row, featured } = props;
  const play = useCardPlayback(props);
  const touch = useTouchControls();
  return (
    <article
      className={cardClass(props)}
      data-artwork-scope
      data-library-menu-target
      {...artworkHoverTint}
      {...playlistDragProps((kind === "album" || kind === "track") && !touch, menu)}
    >
      <div className="music-card__cover" data-artwork>
        {artwork}
        {!row && badge}
      </div>
      <div className="music-card__body">
        <div className="music-card__heading">
          <CardTitle name={name} link={link} detail={detail} play={play.title} />
          {status}
          {row && badge}
        </div>
        {detail && <div className="music-card__detail">{detail}</div>}
      </div>
      {props.trailing && <span className="music-card__trailing">{props.trailing}</span>}
      <CatalogPlaybackButton
        name={name}
        className={featured ? "native-library-page-play" : "music-card__listen"}
        playback={play.button}
        showLabel={play.showLabel}
      />
      <MusicItemMenu {...menu} label={name} favorite={favorite} playback={play.menu} />
    </article>
  );
}
