import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router";
import type { ReactNode } from "react";
import { useAuth } from "../contexts/AuthContext";
import { DiscoverRail } from "../components/DiscoverRail";
import { Search } from "../components/icons";
import RouteLink from "../components/RouteLink";
import { useDebouncedValue } from "../hooks/useDebouncedValue";
import { playlistDirectoryQueryOptions } from "../queryOptions";
import { playlistSearchQuery } from "../utils/api/endpoints/search";
import { AUTOCOMPLETE_DEBOUNCE_MS } from "../utils/globalSearchUtils";
import { PlaylistCards } from "./SearchUnifiedResults";
import { Topics, type ExploreData } from "./ExploreSections";

export function ExploreFilter({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (text: string) => void;
}) {
  return (
    <label className="explore-search">
      <Search aria-hidden="true" />
      <input
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={label}
        aria-label={label}
        autoComplete="off"
      />
    </label>
  );
}

function matchingExploreTopics(
  query: string,
  data: ExploreData | null | undefined,
  directory: { key: string; name: string }[] | undefined,
) {
  const lower = query.toLowerCase();
  const genres = (directory ?? []).map(({ key, name }) => ({ id: "genre-" + key, name }));
  const pool = [
    ...(data?.moods ?? []),
    ...(data?.genres ?? []),
    ...(data?.decades ?? []),
    ...genres,
  ];
  const seen = new Set<string>();
  const matches = pool.filter((item) => {
    if (seen.has(item.id) || !item.name.toLowerCase().includes(lower)) return false;
    seen.add(item.id);
    return true;
  });
  return matches
    .sort((a, b) => Number(b.name.toLowerCase() === lower) - Number(a.name.toLowerCase() === lower))
    .slice(0, 10)
    .map(
      (item) =>
        data?.moods.find((m) => m.id === item.id) ??
        data?.genres.find((g) => g.id === item.id) ??
        item,
    );
}

function ExploreSearchResults({
  query,
  search,
  topicsTitle,
  topics,
  playlists,
}: {
  query: string;
  search: string;
  topicsTitle: string;
  topics: ReturnType<typeof matchingExploreTopics>;
  playlists: Parameters<typeof PlaylistCards>[0]["playlists"] | undefined;
}) {
  return (
    <>
      <Topics title={topicsTitle} topics={topics} />
      {playlists && playlists.length > 0 && (
        <DiscoverRail title="Playlists" viewAllTo={search + "&filter=playlists"}>
          <PlaylistCards playlists={playlists} />
        </DiscoverRail>
      )}
      <RouteLink className="section-show-all" to={search}>
        Search all music for “{query}”
      </RouteLink>
    </>
  );
}

export function ExploreSearch({
  data,
  children,
}: {
  data?: ExploreData | null;
  children: ReactNode;
}) {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const text = params.get("q") ?? "";
  const query = text.trim();
  const term = useDebouncedValue(query, AUTOCOMPLETE_DEBOUNCE_MS);
  const directory = useQuery({
    ...playlistDirectoryQueryOptions(user?.id),
    enabled: !!query && !!user,
  });
  const playlists = useQuery({
    ...playlistSearchQuery(term),
    enabled: term.length >= 2 && term === query,
  });
  const search = "/search?q=" + encodeURIComponent(query);
  const topics = query ? matchingExploreTopics(query, data, directory.data) : [];
  const editorial = Boolean(data?.hasEditorialCatalog);
  const filterLabel = editorial
    ? "Moods, scenes, labels and genres"
    : "Playlists, genres and decades";
  const topicsTitle = editorial ? "Moods, genres and decades" : "Genres and decades";
  const matchingPlaylists = term === query ? playlists.data?.playlists : undefined;
  return (
    <>
      <form
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          if (query) navigate(search);
        }}
      >
        <ExploreFilter
          value={text}
          label={filterLabel}
          onChange={(q) => setParams(q ? { q } : {}, { replace: true, preventScrollReset: true })}
        />
      </form>
      {query ? (
        <ExploreSearchResults
          query={query}
          search={search}
          topicsTitle={topicsTitle}
          topics={topics}
          playlists={matchingPlaylists}
        />
      ) : (
        children
      )}
    </>
  );
}
