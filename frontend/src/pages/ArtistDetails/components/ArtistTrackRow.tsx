import type { ReactNode } from "react";
import { ReleaseCoverImage } from "../../../components/ReleaseCoverImage";
import { Pause, Play } from "../../../components/icons";
import PreviewChip from "../../../components/PreviewChip";
import { PlayingIndicator } from "../../../components/TrackList";
import TooltipButton from "../../../components/TooltipButton";

export function formatTrackDuration(durationMs: number | null | undefined) {
  const duration = Number(durationMs || 0);
  if (!Number.isFinite(duration) || duration <= 0) return "";
  const seconds = Math.floor(duration / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

const TRACK_ROW_DEFAULTS = {
  subtitle: null as string | null,
  loading: false,
  previewOnly: false,
  menu: null as ReactNode,
};

function getTrackPlayLabel(title: string, playing: boolean, previewOnly: boolean) {
  if (playing) return `Pause ${title}`;
  return previewOnly ? `Preview ${title}` : `Play ${title}`;
}

function TrackRowText({
  title,
  subtitle,
  previewOnly,
  onPlay,
}: {
  title: string;
  subtitle: string | null;
  previewOnly: boolean;
  onPlay: (() => void) | null;
}) {
  const inner = (
    <>
      <span className="artist-track__title">{title}</span>
      {subtitle || previewOnly ? (
        <span className="artist-track__subtitle">
          {previewOnly ? (
            <span className="artist-track__preview">
              <PreviewChip />
              {subtitle ? " · " : null}
            </span>
          ) : null}
          {subtitle}
        </span>
      ) : null}
    </>
  );
  if (onPlay) {
    return (
      <button type="button" className="artist-track__text" onClick={onPlay} tabIndex={-1}>
        {inner}
      </button>
    );
  }
  return <span className="artist-track__text">{inner}</span>;
}

export function ArtistTrackRow(rawProps: {
  number: ReactNode;
  title: string;
  subtitle?: string | null;
  artwork?: string | null;
  duration: string;
  active: boolean;
  playing: boolean;
  loading?: boolean;
  previewOnly?: boolean;
  onPlay: (() => void) | null;
  menu?: ReactNode;
}) {
  const {
    number,
    title,
    subtitle,
    artwork,
    duration,
    active,
    playing,
    loading,
    previewOnly,
    onPlay,
    menu,
  } = { ...TRACK_ROW_DEFAULTS, ...rawProps };
  const playLabel = getTrackPlayLabel(title, playing, previewOnly);
  const indicator = active ? <PlayingIndicator row={{ playing, loading }} /> : null;
  const rowClass = `artist-track${active ? " is-active" : ""}${onPlay ? "" : " is-unplayable"}`;
  return (
    <div className={rowClass} data-library-menu-target={menu ? true : undefined} role="listitem">
      <span className="artist-track__lead">
        <span className="artist-track__number" aria-hidden="true">
          {indicator ?? number}
        </span>
        {onPlay ? (
          <TooltipButton
            className="artist-track__play"
            onClick={onPlay}
            label={playLabel}
            aria-label={playLabel}
          >
            {playing ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
          </TooltipButton>
        ) : null}
      </span>
      {artwork !== undefined ? (
        <span className="artist-track__art">
          {artwork ? (
            <ReleaseCoverImage
              src={artwork}
              placeholder={null}
              alt=""
              sizes="48px"
              loading="lazy"
              decoding="async"
            />
          ) : null}
          {indicator ? <span className="artist-track__art-indicator">{indicator}</span> : null}
        </span>
      ) : null}
      <TrackRowText title={title} subtitle={subtitle} previewOnly={previewOnly} onPlay={onPlay} />
      <span className="artist-track__time">{duration}</span>
      {menu ?? <span aria-hidden="true" />}
    </div>
  );
}
