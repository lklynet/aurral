import { useAudioQueue } from "../contexts/audioQueueContext";
import { useLounge } from "../contexts/LoungeContext";
import { normalizePreviewTrack, normalizeStreamQueueTrack } from "../utils/audioQueue";
import { deezerPreviewSearchPath } from "../../../lib/deezerPreview.ts";
import {
  getSearchResultKey,
  getSearchResultLink,
  getTrackAlbumLink,
  getTrackArtistLink,
  type SearchItem,
} from "../utils/searchNavigation";
import { formatDuration } from "../pages/library/libraryShared";
import { searchTrackPayload } from "../pages/searchPageUtils";
import { TrackList, type TrackListRow } from "./TrackList";
import { useSongMenu, useSongSelectionMenu, type SongPick } from "./TrackActions";
import RouteLink from "./RouteLink";

function songQueueTrack(song: SearchItem) {
  const track = {
    id: song.id,
    title: song.title,
    artistMbid: song.artistMbid,
    albumMbid: song.albumMbid,
    trackMbid: song.trackMbid,
    durationMs: song.durationMs,
    albumName: song.albumTitle,
    artworkUrl: song.coverUrl,
  };
  if (song.streamPath) {
    return normalizeStreamQueueTrack({
      ...track,
      artistName: song.artistName,
      libraryTrackId: song.libraryTrackId ?? song.id,
      libraryAlbumId: song.libraryAlbumId,
      libraryArtistId: song.libraryArtistId ?? null,
      streamPath: song.streamPath,
    });
  }
  const artistName = song.artistName?.trim();
  const title = song.title?.trim();
  if (song.inLibrary || !artistName || !title) return null;
  return normalizePreviewTrack(
    {
      ...track,
      id: track.id || `search:${JSON.stringify([artistName, title])}`,
      preview_url: deezerPreviewSearchPath(artistName, title, song.durationMs),
    },
    artistName,
  );
}

function TextLink({ link, text }: { link: { to: string; state?: unknown } | null; text: string }) {
  if (!link) return text;
  return (
    <RouteLink to={link.to} state={link.state}>
      {text}
    </RouteLink>
  );
}

function songSubtitle(song: SearchItem) {
  return (
    <>
      <TextLink link={getTrackArtistLink(song)} text={song.artistName || ""} />
      {song.albumTitle && (
        <>
          {" · "}
          <TextLink link={getTrackAlbumLink(song)} text={song.albumTitle} />
        </>
      )}
    </>
  );
}

function searchSongPick(song: SearchItem, index: number) {
  const key = getSearchResultKey(song, index);
  const queueTrack = songQueueTrack(song);
  const libraryTrackId = queueTrack?.libraryTrackId;
  return {
    key,
    queueTrack,
    song: {
      ...searchTrackPayload(song),
      id: String(key),
      libraryOwned: !!song.inLibrary,
      libraryTrackId,
      libraryAlbumId: song.libraryAlbumId,
      libraryArtistId: song.libraryArtistId,
      deezerAlbumId: song.deezerAlbumId,
    },
  } satisfies SongPick;
}

export function useSearchSongRow(query: string) {
  const { currentTrack, isPlaying, isStarting, isLoading, playTrack, togglePlayPause, preview } =
    useAudioQueue();
  const { lounge } = useLounge();
  const songMenu = useSongMenu();
  const running = isPlaying || isStarting;
  const canPreview = !!preview && !lounge;
  function playback(track: ReturnType<typeof songQueueTrack>) {
    if (!track) return { onPlay: null };
    const active = currentTrack?.id === track.id;
    const sample = !!track.isPreview;
    const toggle = () => {
      if (track.isPreview && preview) {
        if (active && preview.active) preview.end();
        else preview.start(track);
      } else if (active) togglePlayPause();
      else playTrack(track);
    };
    return {
      active,
      playing: active && (running || (sample && preview?.active)),
      loading: active && isLoading,
      previewOnly: sample,
      sample,
      onPlay: !sample || canPreview ? toggle : null,
    };
  }
  return (song: SearchItem, index: number): TrackListRow => {
    const pick = searchSongPick(song, index);
    const titleLink = getSearchResultLink(song, { query });
    return {
      key: pick.key,
      title: song.title || "Unknown track",
      titleLink,
      number: index + 1,
      subtitle: titleLink ? songSubtitle(song) : song.artistName,
      cover: { src: song.coverUrl, label: song.albumTitle || song.title },
      ...playback(pick.queueTrack),
      libraryTrackId: pick.song.libraryTrackId,
      time: formatDuration(song.durationMs),
      menu: songMenu(pick.song, pick.queueTrack),
    };
  };
}

export default function SearchSongList({
  songs,
  label,
  query,
}: {
  songs: SearchItem[];
  label: string;
  query: string;
}) {
  const row = useSearchSongRow(query);
  const selectSongs = useSongSelectionMenu();
  return (
    <TrackList
      label={label}
      rows={songs.map(row)}
      variant="compact"
      selectionMenu={selectSongs(songs.map(searchSongPick))}
    />
  );
}
