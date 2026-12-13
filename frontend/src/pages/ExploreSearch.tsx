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
  const lower = query.toLowerCase();
  const genres = (directory.data ?? []).map(({ key, name }) => ({ id: "genre-" + key, name }));
  const topics = [...(data?.decades ?? []), ...genres]
    .filter((item) => item.name.toLowerCase().includes(lower))
    .sort((a, b) => Number(b.name.toLowerCase() === lower) - Number(a.name.toLowerCase() === lower))
    .slice(0, 10)
    .map((item) => data?.genres.find((g) => g.id === item.id) ?? item);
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
          label="Playlists, genres and decades"
          onChange={(q) => setParams(q ? { q } : {}, { replace: true, preventScrollReset: true })}
        />
      </form>
      {query ? (
        <>
          <Topics title="Genres and decades" topics={topics} />
          {term === query && playlists.data?.playlists.length ? (
            <DiscoverRail title="Playlists" viewAllTo={search + "&filter=playlists"}>
              <PlaylistCards playlists={playlists.data.playlists} />
            </DiscoverRail>
          ) : null}
          <RouteLink className="section-show-all" to={search}>
            Search all music for “{query}”
          </RouteLink>
        </>
      ) : (
        children
      )}
    </>
  );
}
