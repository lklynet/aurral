import { Music, Pause, Play } from "./icons";
import ArtistImage, { imageCandidates } from "./ArtistImage";
import { DotLoader } from "./DotLoader";
import { ReleaseCoverImage } from "./ReleaseCoverImage";
import SearchLibraryCheck from "./SearchLibraryCheck";
import RouteLink from "./RouteLink";
import {
  SearchAlbumAction,
  SearchAlbumStatus,
  getAlbumCardMeta,
  isSearchAlbum,
  useSearchAlbumState,
  type SearchAlbum,
} from "./SearchAlbumResults";
import { SongDownload, useSongPlayback } from "./SearchSongList";
import { useToast } from "../contexts/ToastContext";
import { isAlbumCompleteInLibrary } from "../utils/albumAddAction";
import { useArtistPreviewPlayback } from "../hooks/useArtistPreviewPlayback";
import { getArtistRecordId } from "../utils/artistTaste";
import {
  getReleaseTypeLabel,
  getSearchResultLink,
  type SearchItem,
} from "../utils/searchNavigation";

type AlbumProps = {
  canAddAlbum: boolean;
  pendingAlbumIds: Record<string, boolean | undefined>;
  onAlbumAction: (album: SearchAlbum) => void;
};

function PlayButtonIcon({ loading, playing }: { loading: boolean; playing: boolean }) {
  if (loading) return <DotLoader size="xs" label={null} />;
  return playing ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />;
}

function PlayButton({
  label,
  playing,
  loading = false,
  text = playing ? "Pause" : "Play",
  onPlay,
}: {
  label: string;
  playing: boolean;
  loading?: boolean;
  text?: string;
  onPlay: () => void;
}) {
  return (
    <button
      type="button"
      className="native-library-page-play"
      aria-label={label}
      aria-busy={loading || undefined}
      onClick={onPlay}
    >
      <PlayButtonIcon loading={loading} playing={playing} />
      {text}
    </button>
  );
}

function ArtistPlay({ item }: { item: SearchItem }) {
  const { showInfo } = useToast();
  const name = item.name || "";
  const { canPlayArtistPreview, isArtistPreviewActive, isLoadingPreview, playArtistPreview } =
    useArtistPreviewPlayback({
      mbid: getArtistRecordId(item),
      artistName: name,
      isInLibrary: Boolean(item.inLibrary),
    });
  if (!canPlayArtistPreview) return null;
  return (
    <PlayButton
      label={
        isArtistPreviewActive
          ? `Pause ${name}`
          : `Play ${name}${item.inLibrary ? "" : " top tracks"}`
      }
      playing={isArtistPreviewActive}
      loading={isLoadingPreview}
      onPlay={async () => {
        if (!(await playArtistPreview())) showInfo(`No preview found for ${name}`);
      }}
    />
  );
}

function AlbumAction({
  album,
  canAddAlbum,
  pendingAlbumIds,
  onAlbumAction,
}: AlbumProps & { album: SearchAlbum }) {
  const state = useSearchAlbumState(album, Boolean(album.id && pendingAlbumIds[album.id]));
  return (
    <>
      <SearchAlbumStatus state={state} releaseDate={album.releaseDate} />
      <SearchAlbumAction
        album={album}
        state={state}
        canAddAlbum={canAddAlbum}
        onAlbumAction={onAlbumAction}
        showLabel
      />
    </>
  );
}

function SongAction({ song, canDownload }: { song: SearchItem; canDownload: boolean }) {
  const playback = useSongPlayback(song);
  const title = song.title || "";
  return (
    <>
      {playback ? (
        <PlayButton
          label={`${playback.verb} ${title}`}
          playing={playback.playing}
          loading={playback.loading}
          text={playback.verb}
          onPlay={playback.toggle}
        />
      ) : null}
      {canDownload && !song.inLibrary ? <SongDownload song={song} showLabel /> : null}
    </>
  );
}

function artistImageProps(item: SearchItem) {
  return {
    src: item.image || item.imageUrl,
    mbid: getArtistRecordId(item),
    isInLibrary: Boolean(item.inLibrary),
    thumbnail: false,
  };
}

export function topResultArtwork(item: SearchItem) {
  return item.type === "artist" ? imageCandidates(artistImageProps(item))[0]?.src : item.coverUrl;
}

function topMeta(item: SearchItem) {
  if (item.type === "artist") return "Artist";
  if (item.type === "album") return `${getReleaseTypeLabel(item)} · ${getAlbumCardMeta(item)}`;
  return ["Song", item.artistName].filter(Boolean).join(" · ");
}

function TopResultAction({ item, ...albumProps }: AlbumProps & { item: SearchItem }) {
  if (item.type === "artist") return <ArtistPlay item={item} />;
  if (item.type === "album" && isSearchAlbum(item)) {
    return <AlbumAction album={item} {...albumProps} />;
  }
  if (item.type === "track") {
    return <SongAction song={item} canDownload={albumProps.canAddAlbum} />;
  }
  return null;
}

export default function SearchTopResult({
  item,
  query,
  ...albumProps
}: AlbumProps & {
  item: SearchItem;
  query: string;
}) {
  const name = (item.type === "artist" ? item.name : item.title) || "";
  const link = getSearchResultLink(item, { query });
  const owned =
    item.type === "album" ? isAlbumCompleteInLibrary({ status: item.status }) : item.inLibrary;

  return (
    <article className={`search-top${item.type === "artist" ? " search-top--artist" : ""}`}>
      <span className="search-top__art" aria-hidden="true">
        {item.type === "artist" ? (
          <ArtistImage {...artistImageProps(item)} artistName={item.name} alt="" sizes="13rem" />
        ) : (
          <ReleaseCoverImage
            src={item.coverUrl}
            alt=""
            sizes="13rem"
            placeholder={
              <span className="search-top__placeholder">
                <Music className="artist-icon-lg" />
              </span>
            }
          />
        )}
      </span>
      <div className="search-top__body">
        <h3 className="search-top__name">
          {link ? (
            <RouteLink to={link.to} state={link.state} className="search-top__link card-link">
              {name}
            </RouteLink>
          ) : (
            name
          )}
          {owned ? <SearchLibraryCheck /> : null}
        </h3>
        <p className="search-top__meta">{topMeta(item)}</p>
        <div className="search-top__action">
          <TopResultAction item={item} {...albumProps} />
        </div>
      </div>
    </article>
  );
}
