import { TrackDownloadDetail } from "./TrackDownloadStatus";
import { MusicCard } from "./MusicCard";
import { trackPlayback } from "./playbackAction";
import { ReleaseCoverImage } from "./ReleaseCoverImage";
import type { TrackListRow } from "./TrackList";
import type { ReactNode } from "react";

export function TrackCard({
  track,
  list,
  trailing,
  featured,
}: {
  track: TrackListRow;
  list?: boolean;
  trailing?: ReactNode;
  featured?: boolean;
}) {
  const { title, titleLink, cover, album, artist, favorite, menu } = track;
  const artistName = track.subtitle;
  return (
    <MusicCard
      kind="track"
      name={title}
      row={list}
      featured={featured}
      link={titleLink ?? { to: album?.to || artist?.to || "/library/tracks" }}
      artwork={<ReleaseCoverImage src={cover?.src} alt="" loading="lazy" />}
      detail={
        track.downloadStatus ? (
          <TrackDownloadDetail status={track.downloadStatus}>{artistName}</TrackDownloadDetail>
        ) : (
          <>Song{artistName ? <> · {artistName}</> : null}</>
        )
      }
      status={
        list && track.previewOnly && track.onPlay ? <span className="sr-only">Preview</span> : null
      }
      trailing={trailing}
      playback={trackPlayback(track)}
      favorite={favorite}
      menu={menu}
    />
  );
}
