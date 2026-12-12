import { MusicCard } from "./MusicCard";
import { trackPlayback } from "./playbackAction";
import { ReleaseCoverImage } from "./ReleaseCoverImage";
import type { TrackListRow } from "./TrackList";

export function TrackCard({
  track,
  list,
  featured,
}: {
  track: TrackListRow;
  list?: boolean;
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
      detail={<>Song{artistName ? <> · {artistName}</> : null}</>}
      playback={trackPlayback(track)}
      favorite={favorite}
      menu={menu}
    />
  );
}
