import type { FavoriteControl } from "./FavoriteButton";
import type { ArtistMatchFields } from "../../../lib/artistMatch.ts";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import type { CatalogPlayback } from "../hooks/useCatalogPlayback";
import { getCatalogArtistId, type ArtistFeedbackAction } from "../utils/artistTaste";
import { getArtistFeedbackFlags } from "../utils/discoveryFeedback";
import { useArtistMenu } from "./ArtistContextMenu";
import ArtistImage from "./ArtistImage";
import { useCatalogFavorite } from "../hooks/useCatalogFavorites";
import { MusicCard } from "./MusicCard";
import SearchLibraryCheck from "./SearchLibraryCheck";

type CardArtist = ArtistMatchFields & {
  navigateTo?: string | null;
  image?: string | null;
  imageUrl?: string | null;
};

export function artistPlayback(
  playbackFor: CatalogPlayback,
  artist: CardArtist,
  inLibrary: boolean | undefined,
) {
  const id = getCatalogArtistId(artist);
  if (!id || !artist.name || inLibrary === undefined) return null;
  return playbackFor({
    kind: inLibrary && UUID_REGEX.test(id) ? "library-artist" : "artist",
    id,
    name: artist.name,
  });
}

function artistCardInfo(artist: CardArtist, isInLibrary?: boolean, to?: string | null) {
  const id = getCatalogArtistId(artist);
  const path = to || (id ? `/artist/${id}` : null);
  const name = artist.name || "Unknown artist";
  const image = artist.image || artist.imageUrl;
  const link = path
    ? {
        to: path,
        state: { artistName: name, artistImage: image || undefined, inLibrary: isInLibrary },
      }
    : null;
  const item = id && UUID_REGEX.test(id) ? { kind: "artist" as const, id, name } : null;
  return { id, name, image, link, item };
}

export function ArtistCard<A extends CardArtist>({
  artist,
  isInLibrary,
  to,
  subtitle,
  playbackFor,
  onFeedback,
  artistFeedbackLookup,
  row,
  featured,
  unresolved,
}: {
  artist: A;
  isInLibrary: boolean | undefined;
  to?: string | null;
  subtitle?: string | null;
  playbackFor: CatalogPlayback;
  onFeedback?: (
    artist: A,
    action: ArtistFeedbackAction,
    options: { isSelected: boolean },
  ) => unknown;
  artistFeedbackLookup?: Parameters<typeof getArtistFeedbackFlags>[0] | null;
  row?: boolean;
  featured?: boolean;
  unresolved?: {
    favorite: FavoriteControl;
    playback: ReturnType<CatalogPlayback>;
    resolve: () => unknown;
  };
}) {
  const { id, name, image, link, item } = artistCardInfo(artist, isInLibrary, to);
  const selected =
    !!artistFeedbackLookup && !!getArtistFeedbackFlags(artistFeedbackLookup, artist).less_like_this;
  const playback = unresolved
    ? unresolved.playback
    : artistPlayback(playbackFor, artist, isInLibrary);
  const favorite = useCatalogFavorite(item);
  const { menu, dialog } = useArtistMenu({
    name,
    link,
    mbid: item?.id,
    onMenuOpen: unresolved?.resolve,
    items: playback?.items,
    plugins: playback?.pluginItems,
    selected,
    onFeedback:
      onFeedback && (() => onFeedback(artist, "less_like_this", { isSelected: selected })),
  });
  return (
    <>
      <MusicCard
        kind="artist"
        row={row}
        featured={featured}
        name={name}
        link={link}
        artwork={<ArtistImage src={image} mbid={id} alt="" isInLibrary={isInLibrary} />}
        playback={playback}
        favorite={item ? favorite : unresolved?.favorite}
        status={isInLibrary && <SearchLibraryCheck size="sm" />}
        detail={subtitle}
        menu={menu}
      />
      {dialog}
    </>
  );
}
