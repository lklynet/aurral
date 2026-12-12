import { useQuery } from "@tanstack/react-query";
import { artistPlaylistsQueryOptions } from "../../../utils/api/endpoints/artists.ts";
import { DiscoverPlaylistSection } from "../../DiscoverPlaylistSection";

export function ArtistDetailsPlaylists({ mbid, artistName }: { mbid: string; artistName: string }) {
  const { data } = useQuery(artistPlaylistsQueryOptions(mbid, artistName));
  return (
    <DiscoverPlaylistSection
      title={`Featuring ${artistName}`}
      className="artist-section"
      playlists={data?.playlists}
    />
  );
}
