import { userToggle } from "../../hooks/userToggle.ts";
import { GUEST } from "../../utils/server.ts";

const videos = userToggle("artist-videos", true);

export function useArtistVideos() {
  return videos.use() && !GUEST;
}
