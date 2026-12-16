import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { staticPlaylistsClient } from "../../../utils/api/clients/staticPlaylists.ts";
import { resolveAuthenticatedApiAssetUrl } from "../../../utils/api/core.ts";
import { useAuth } from "../../../contexts/AuthContext";
import { useDebouncedValue } from "../../../hooks/useDebouncedValue";
import { PlaylistArtworkThumb } from "../../../components/PlaylistArtworkThumb";
import TooltipButton from "../../../components/TooltipButton";
import { Check, Music, Plus, Search, X } from "../../../components/icons";
import { genreKey, MAX_GENRE_VALUE_LENGTH } from "./facets.ts";

const client = staticPlaylistsClient["smart-playlists"];
export type SmartOptionsResponse = InferResponseType<typeof client.$get, 200>;
export type SmartSong = SmartOptionsResponse["seeds"][number];

export function GenreSearch({
  selected,
  onToggle,
}: {
  selected: string[];
  onToggle: (name: string) => void;
}) {
  const { user, hasFeature } = useAuth();
  const [query, setQuery] = useState("");
  const input = query.trim();
  const search = useDebouncedValue(input, 200);
  const canSearchValues = hasFeature("smartPlaylistValues");

  const results = useQuery({
    queryKey: ["smart-facet-genres", user?.id, search],
    enabled: canSearchValues && search.length > 0,
    queryFn: ({ signal }) =>
      parseResponse(
        client.values.$get({ query: { field: "genre", q: search } }, { init: { signal } }),
      ),
    gcTime: 0,
    retry: false,
  });

  if (!canSearchValues) {
    return (
      <form
        className="smart-inline-input"
        onSubmit={(e) => {
          e.preventDefault();
          if (input) {
            onToggle(input);
            setQuery("");
          }
        }}
      >
        <Search aria-hidden="true" />
        <input
          type="search"
          aria-label="Add genre"
          placeholder="Type a genre and press Enter"
          value={query}
          maxLength={MAX_GENRE_VALUE_LENGTH}
          onChange={(e) => setQuery(e.target.value)}
        />
      </form>
    );
  }

  const values = results.data?.values ?? [];
  const isSelected = (name: string) => selected.some((item) => genreKey(item) === genreKey(name));

  return (
    <div className="smart-picker-box">
      <label className="smart-inline-input">
        <Search aria-hidden="true" />
        <input
          type="search"
          aria-label="Search genres"
          placeholder="Search all genres in your Library"
          value={query}
          maxLength={MAX_GENRE_VALUE_LENGTH}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      {input.length > 0 && !results.isLoading && (
        <div className="smart-dropdown">
          {values.length === 0 ? (
            <span className="smart-dropdown-empty">No matching genres in your Library</span>
          ) : (
            values.slice(0, 10).map((name) => {
              const active = isSelected(name);
              const wouldOverflow =
                !active && [...selected, name].join(", ").length > MAX_GENRE_VALUE_LENGTH;
              return (
                <button
                  key={name}
                  type="button"
                  className="smart-dropdown-row"
                  aria-pressed={active}
                  disabled={wouldOverflow}
                  onClick={() => {
                    onToggle(name);
                    setQuery("");
                  }}
                >
                  <span>{name}</span>
                  {active ? <Check aria-hidden="true" /> : <Plus aria-hidden="true" />}
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}

export function ArtistPicker({
  artists,
  onAdd,
  onRemove,
}: {
  artists: string[];
  onAdd: (artist: string) => void;
  onRemove: (artist: string) => void;
}) {
  const { user, hasFeature } = useAuth();
  const [query, setQuery] = useState("");
  const input = query.trim();
  const search = useDebouncedValue(input, 200);
  const canSearchValues = hasFeature("smartPlaylistValues");

  const results = useQuery({
    queryKey: ["smart-facet-artists", user?.id, search],
    enabled: canSearchValues && search.length > 0,
    queryFn: ({ signal }) =>
      parseResponse(
        client.values.$get({ query: { field: "artist", q: search } }, { init: { signal } }),
      ),
    gcTime: 0,
    retry: false,
  });

  const existing = new Set(artists.map((a) => a.toLowerCase()));
  const matches = (results.data?.values ?? []).filter((name) => !existing.has(name.toLowerCase()));

  return (
    <div className="smart-facet">
      <div className="smart-facet-head">
        <span className="smart-facet-label">Artists</span>
      </div>
      {canSearchValues ? (
        <div className="smart-picker-box">
          <label className="smart-inline-input">
            <Search aria-hidden="true" />
            <input
              type="search"
              aria-label="Filter by artist"
              placeholder="Any artist"
              value={query}
              maxLength={180}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          {input.length > 0 && !results.isLoading && (
            <div className="smart-dropdown">
              {matches.length === 0 ? (
                <span className="smart-dropdown-empty">No matching artists</span>
              ) : (
                matches.slice(0, 8).map((name) => (
                  <button
                    key={name}
                    type="button"
                    className="smart-dropdown-row"
                    onClick={() => {
                      onAdd(name);
                      setQuery("");
                    }}
                  >
                    <span>{name}</span>
                    <Plus aria-hidden="true" />
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      ) : (
        <form
          className="smart-inline-input"
          onSubmit={(e) => {
            e.preventDefault();
            if (input && !existing.has(input.toLowerCase())) {
              onAdd(input);
              setQuery("");
            }
          }}
        >
          <Search aria-hidden="true" />
          <input
            type="search"
            aria-label="Filter by artist"
            placeholder="Type artist and press Enter"
            value={query}
            maxLength={180}
            onChange={(e) => setQuery(e.target.value)}
          />
        </form>
      )}
      {artists.length > 0 && (
        <div className="smart-picks">
          {artists.map((artist) => (
            <button
              key={artist}
              type="button"
              className="smart-pick smart-pick--removable"
              aria-pressed="true"
              onClick={() => onRemove(artist)}
            >
              <span>{artist}</span>
              <X aria-hidden="true" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function SeedPicker({
  seeds,
  seedSongs,
  canAdd,
  onAdd,
  onRemove,
}: {
  seeds: number[];
  seedSongs: SmartSong[];
  canAdd: boolean;
  onAdd: (song: SmartSong) => void;
  onRemove: (id: number) => void;
}) {
  const [query, setQuery] = useState("");
  const input = query.trim();
  const search = useDebouncedValue(input, 200);

  const results = useQuery({
    queryKey: ["smart-songs", search],
    enabled: canAdd && search.length > 0,
    queryFn: ({ signal }) =>
      parseResponse(client.songs.$get({ query: { q: search } }, { init: { signal } })),
    gcTime: 0,
    retry: false,
  });

  const rows = (results.data?.tracks ?? []).filter((t) => !seeds.includes(t.libraryTrackId));

  return (
    <div className="smart-facet">
      <div className="smart-facet-head">
        <span className="smart-facet-label">Sounds like</span>
      </div>
      {canAdd && seeds.length < 5 && (
        <div className="smart-picker-box">
          <label className="smart-inline-input">
            <Music aria-hidden="true" />
            <input
              type="search"
              aria-label="Find a seed song"
              placeholder="Pick a seed song"
              value={query}
              maxLength={180}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          {input.length > 0 && !results.isLoading && (
            <div className="smart-dropdown">
              {rows.length === 0 ? (
                <span className="smart-dropdown-empty">No analyzed songs match</span>
              ) : (
                rows.slice(0, 8).map((song) => (
                  <button
                    key={song.id}
                    type="button"
                    className="smart-dropdown-row smart-dropdown-row--song"
                    onClick={() => {
                      onAdd(song);
                      setQuery("");
                    }}
                  >
                    <PlaylistArtworkThumb
                      sizes="32px"
                      artworkUrl={resolveAuthenticatedApiAssetUrl(song.artworkUrl)}
                      name={song.title}
                    />
                    <span className="smart-song">
                      <strong>{song.title}</strong>
                      <small>{song.artist}</small>
                    </span>
                    <Plus aria-hidden="true" />
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      )}
      {seeds.length > 0 && (
        <div className="smart-seeds">
          {seeds.map((id) => {
            const song = seedSongs.find((s) => s.libraryTrackId === id);
            return (
              <div key={id} className="smart-seed">
                {song ? (
                  <>
                    <PlaylistArtworkThumb
                      sizes="32px"
                      artworkUrl={resolveAuthenticatedApiAssetUrl(song.artworkUrl)}
                      name={song.title}
                    />
                    <div className="smart-song">
                      <strong>{song.title}</strong>
                      <small>{song.artist}</small>
                    </div>
                  </>
                ) : (
                  <span>Song unavailable</span>
                )}
                <TooltipButton
                  className="btn btn-ghost btn-icon btn-sm"
                  label={`Remove ${song?.title ?? "song"}`}
                  onClick={() => onRemove(id)}
                >
                  <X aria-hidden="true" />
                </TooltipButton>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
