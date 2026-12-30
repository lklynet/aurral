import { trackLoad } from "./routeModules.ts";

export const chromeModules = {
  globalPlayerBar: trackLoad(() => import("../components/GlobalPlayerBar")),
  sidebarPlaylists: trackLoad(() => import("../components/SidebarPlaylists")),
  sidebarSortablePlaylists: trackLoad(() => import("../components/SidebarSortablePlaylists")),
};
