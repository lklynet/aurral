import { userToggle } from "../../hooks/userToggle.ts";

export const { use: useArtistVideos } = userToggle("artist-videos", true);
