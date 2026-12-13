import { DiscoverPlaylistSection } from "../DiscoverPlaylistSection";
import { playlistCategoryPath, useMadeForYou } from "../usePlaylistShelf";

export function LibraryHomeMixes() {
  const { data } = useMadeForYou();
  return (
    <DiscoverPlaylistSection
      title="Your mixes"
      playlists={data?.mixes}
      viewAllTo={playlistCategoryPath("made-for-you")}
    />
  );
}
