import { bumpLibraryPageGeneration, queryClient, queryKeys } from "../queryClient.ts";
import { clearBootLibraryHome, clearBootResponses } from "./bootPrefetch.ts";

export const clearLibraryPageCache = () => {
  clearBootLibraryHome();
  clearBootResponses();
  bumpLibraryPageGeneration();
  return queryClient.removeQueries({
    queryKey: queryKeys.libraryPagePrefix,
    predicate: (query) => query.state.fetchStatus !== "fetching",
  });
};

export const invalidateLibraryViews = () => {
  clearLibraryPageCache();
  void queryClient.invalidateQueries({
    queryKey: queryKeys.libraryAlbumTracksPrefix,
    refetchType: "none",
  });
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.libraryPagePrefix }),
    queryClient.invalidateQueries({ queryKey: queryKeys.libraryViewPrefix }),
  ]);
};
