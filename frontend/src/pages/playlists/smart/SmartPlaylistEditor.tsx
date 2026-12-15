import { useMemo, useState } from "react";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import * as v from "valibot";
import {
  smartRecipeSchema,
  smartSorts,
  type SmartRecipe,
  type SmartRule,
} from "../../../../../lib/smartPlaylist.ts";
import { staticPlaylistsClient } from "../../../utils/api/clients/staticPlaylists.ts";
import { resolveAuthenticatedApiAssetUrl } from "../../../utils/api/core.ts";
import { getApiErrorMessage } from "../../../utils/api/errors.ts";
import { normalizeStreamQueueTrack } from "../../../utils/audioQueue";
import { formatTrackTotal } from "../../../utils/trackAvailability";
import { useAuth } from "../../../contexts/AuthContext";
import { useAudioQueue } from "../../../contexts/audioQueueContext";
import { useToast } from "../../../contexts/ToastContext";
import { useDebouncedValue } from "../../../hooks/useDebouncedValue";
import { useStaticPlaylists } from "../../../hooks/useStaticPlaylists";
import { useMediaQuery } from "../../../hooks/useMediaQuery";
import { Select } from "../../../components/Select";
import { TrackList } from "../../../components/TrackList";
import { useSongMenu, useSongSelectionMenu } from "../../../components/TrackActions";
import TooltipButton from "../../../components/TooltipButton";
import StatePanel from "../../../components/StatePanel";
import { DotLoader } from "../../../components/DotLoader";
import { ChevronRight, Pause, Play, X } from "../../../components/icons";
import { SettingsPane, SettingsShell } from "../../Settings/SettingsLayout";
import { formatAlbumDuration, formatDuration } from "../../library/libraryShared";
import {
  buildRecipeFromFacets,
  genreKey,
  MAX_GENRE_VALUE_LENGTH,
  parseRecipeFacets,
  toggleDecade,
  toggleGenre,
  toggleListening,
  type FacetState,
  type ListeningFacet,
} from "./facets.ts";
import {
  ArtistPicker,
  GenreSearch,
  SeedPicker,
  type SmartOptionsResponse,
  type SmartSong,
} from "./FacetPickers.tsx";
import { ruleSummary } from "./ruleDetails.ts";
import "./smartPlaylist.css";

const client = staticPlaylistsClient["smart-playlists"];
type LibraryFacets = SmartOptionsResponse["library"];

type Props = {
  playlist?: { id: string; name: string };
  onClose: () => void;
  onSaved: (id: string) => void;
};

const LIMIT_CHOICES = [25, 50, 100, 250, 500];
const ARTIST_CAP_CHOICES = [0, 1, 2, 3, 5];

function fallbackDecades() {
  const current = Math.floor(new Date().getFullYear() / 10) * 10;
  return [current - 40, current - 30, current - 20, current - 10, current];
}

function formatYearRange(range: readonly [number, number] | null | undefined) {
  if (!range) return "";
  return range[0] === range[1] ? String(range[0]) : `${range[0]} to ${range[1]}`;
}

function previewLength(tracks: SmartSong[], mobile: boolean) {
  const count = formatTrackTotal(tracks.length);
  if (mobile) return count;
  const duration = formatAlbumDuration(tracks.reduce((total, t) => total + (t.durationMs ?? 0), 0));
  return [count, duration].filter(Boolean).join(" · ");
}

function Preview({ tracks, name, status }: { tracks: SmartSong[]; name: string; status: string }) {
  const mobile = useMediaQuery("(max-width: 767px)");
  const [expanded, setExpanded] = useState(false);
  const [all, setAll] = useState(false);
  const { playTrack, togglePlayPause, matchesSource, currentTrack, isPlaying } = useAudioQueue();
  const menu = useSongMenu();
  const selection = useSongSelectionMenu();

  const picks = tracks.map((t) => ({
    key: t.id,
    song: { ...t, artistName: t.artist, trackName: t.title, albumName: t.album },
    queueTrack: normalizeStreamQueueTrack(t),
  }));
  const queue = picks.map((p) => p.queueTrack);
  const source = { type: "smart-preview", id: tracks.map((t) => t.id).join(","), label: name };
  const active = matchesSource(source);

  const first = queue[0];
  const playing = active && isPlaying;
  const visibleLimit = mobile ? 5 : 8;

  return (
    <>
      <div className="smart-preview-head">
        <div className="smart-preview-meta">
          {mobile ? (
            <button
              type="button"
              className="btn btn-ghost smart-preview-toggle"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              Preview <ChevronRight aria-hidden="true" />
            </button>
          ) : (
            <h3>Preview</h3>
          )}
          <small role="status">{status || previewLength(tracks, mobile)}</small>
        </div>
        <TooltipButton
          className="btn btn-primary btn-round-lg"
          label={playing ? "Pause preview" : "Play preview"}
          onClick={() =>
            active ? togglePlayPause() : first && playTrack(first, { source, queue })
          }
        >
          {playing ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
        </TooltipButton>
      </div>
      {(!mobile || expanded) && (
        <>
          <TrackList
            variant="compact"
            label="Matching tracks"
            selectionMenu={selection(picks, source)}
            rows={picks
              .slice(0, all ? undefined : visibleLimit)
              .map(({ key, song, queueTrack }, index) => {
                const current = active && currentTrack?.id === queueTrack.id;
                return {
                  key,
                  number: index + 1,
                  title: song.title,
                  subtitle: song.artist,
                  cover: {
                    src: resolveAuthenticatedApiAssetUrl(song.artworkUrl),
                    label: song.album,
                  },
                  time: formatDuration(song.durationMs),
                  active: current,
                  playing: current && isPlaying,
                  onPlay: () =>
                    current ? togglePlayPause() : playTrack(queueTrack, { source, queue }),
                  libraryTrackId: song.libraryTrackId,
                  ...menu(song, queueTrack, source),
                };
              })}
          />
          {tracks.length > visibleLimit && (
            <button type="button" className="btn btn-ghost smart-more" onClick={() => setAll(!all)}>
              {all ? "Show less" : `Show all ${tracks.length}`}
            </button>
          )}
        </>
      )}
    </>
  );
}

function PreviewResult({ state, name }: { state: ReturnType<typeof usePreview>; name: string }) {
  const { valid, preview, ready } = state;

  if (preview.isError)
    return <StatePanel role="alert" title="Couldn’t preview tracks" onRetry={preview.refetch} />;
  if (!preview.data) return <DotLoader label="Finding tracks" />;
  const pending = valid ? "Updating…" : "Last preview";
  if (!preview.data.tracks.length)
    return (
      <StatePanel
        title="No matching tracks"
        message={ready ? "Try loosening a filter." : pending}
      />
    );
  return <Preview tracks={preview.data.tracks} name={name} status={ready ? "" : pending} />;
}

function usePreview(recipe: SmartRecipe) {
  const valid = v.is(smartRecipeSchema, recipe);
  const draft = useDebouncedValue(recipe, 250);
  const { user } = useAuth();
  const preview = useQuery({
    queryKey: ["smart-preview", user?.id, draft],
    queryFn: ({ signal }) =>
      parseResponse(client.preview.$post({ json: draft }, { init: { signal } })),
    enabled: valid && draft === recipe,
    placeholderData: keepPreviousData,
    gcTime: 0,
    retry: false,
  });
  return {
    valid,
    preview,
    ready: valid && draft === recipe && preview.isSuccess && !preview.isPlaceholderData,
  };
}

function genreRows(selected: string[], library?: LibraryFacets) {
  const topGenres = library?.genres ?? [];
  const topKeys = new Set(topGenres.map((g) => genreKey(g.name)));
  const extras: { name: string; count: number | null }[] = selected
    .filter((g) => !topKeys.has(genreKey(g)))
    .map((name) => ({ name, count: null }));
  return [...topGenres, ...extras];
}

function GenresSection({
  selected,
  library,
  onToggle,
}: {
  selected: string[];
  library?: LibraryFacets;
  onToggle: (name: string) => void;
}) {
  const [searchOpen, setSearchOpen] = useState(false);
  const visible = genreRows(selected, library);
  if (!visible.length && library) return null;

  const hasMore = library ? library.genreTotal > library.genres.length : true;

  return (
    <section className="smart-facet" aria-label="Genres">
      <div className="smart-facet-head">
        <span className="smart-facet-label">Genres</span>
        {library &&
          (hasMore ? (
            <button
              type="button"
              className="smart-facet-link"
              aria-expanded={searchOpen}
              onClick={() => setSearchOpen((open) => !open)}
            >
              {searchOpen ? "Hide search" : `Search all ${library.genreTotal}`}
            </button>
          ) : (
            <span className="smart-facet-meta">{library.genreTotal} in Library</span>
          ))}
      </div>
      {visible.length > 0 && (
        <div className="smart-picks">
          {visible.map((genre) => {
            const active = selected.some((item) => genreKey(item) === genreKey(genre.name));
            const disabled =
              !active && [...selected, genre.name].join(", ").length > MAX_GENRE_VALUE_LENGTH;
            return (
              <button
                key={genre.name}
                type="button"
                className="smart-pick"
                aria-pressed={active}
                disabled={disabled}
                onClick={() => onToggle(genre.name)}
              >
                <span>{genre.name}</span>
                {genre.count !== null && <span className="smart-pick-count">{genre.count}</span>}
              </button>
            );
          })}
        </div>
      )}
      {(searchOpen || !library) && <GenreSearch selected={selected} onToggle={onToggle} />}
    </section>
  );
}

function EraSection({
  selected,
  library,
  onToggle,
}: {
  selected: number[];
  library?: LibraryFacets;
  onToggle: (decade: number) => void;
}) {
  const available = library ? library.decades.map((d) => d.decade) : fallbackDecades();
  const visible = [...new Set([...available, ...selected])].sort((a, b) => a - b);
  if (!visible.length) return null;

  const yearRange = formatYearRange(library?.yearRange);

  return (
    <section className="smart-facet" aria-label="Era">
      <div className="smart-facet-head">
        <span className="smart-facet-label">Era</span>
        {yearRange && <span className="smart-facet-meta">{yearRange}</span>}
      </div>
      <div className="smart-picks">
        {visible.map((decade) => (
          <button
            key={decade}
            type="button"
            className="smart-pick"
            aria-pressed={selected.includes(decade)}
            onClick={() => onToggle(decade)}
          >
            {decade}s
          </button>
        ))}
      </div>
    </section>
  );
}

const LISTENING_OPTIONS: readonly { id: ListeningFacet; label: string }[] = [
  { id: "favorites", label: "Favorites" },
  { id: "notPlayedRecently", label: "Not heard in 30d" },
  { id: "neverPlayed", label: "Never played" },
  { id: "addedRecently", label: "Added recently" },
];

function ListeningSection({
  selected,
  library,
  onToggle,
}: {
  selected: Record<ListeningFacet, boolean>;
  library?: LibraryFacets;
  onToggle: (id: ListeningFacet) => void;
}) {
  const counts = library?.listening;
  const total = library?.total ?? 0;
  const items = LISTENING_OPTIONS.filter((item) => {
    if (selected[item.id]) return true;
    if (!counts) return true;
    const count = counts[item.id];
    return item.id === "favorites" ? count > 0 : count > 0 && count < total;
  });
  if (!items.length) return null;

  return (
    <section className="smart-facet" aria-label="Listening">
      <div className="smart-facet-head">
        <span className="smart-facet-label">Listening</span>
      </div>
      <div className="smart-picks">
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            className="smart-pick"
            aria-pressed={selected[item.id]}
            onClick={() => onToggle(item.id)}
          >
            <span>{item.label}</span>
            {counts && <span className="smart-pick-count">{counts[item.id]}</span>}
          </button>
        ))}
      </div>
    </section>
  );
}

function SavedRulesSection({
  rules,
  match,
  playlists,
  onRemove,
}: {
  rules: SmartRule[];
  match: SmartRecipe["match"];
  playlists: { id: string; name: string }[];
  onRemove: (index: number) => void;
}) {
  if (!rules.length) return null;
  return (
    <section className="smart-facet" aria-label="Saved rules">
      <div className="smart-facet-head">
        <span className="smart-facet-label">
          {match === "any" ? "Saved rules (match any)" : "Saved rules"}
        </span>
      </div>
      <div className="smart-picks">
        {rules.map((rule, index) => (
          <button
            key={`${rule.field}-${rule.op}-${rule.value}-${index}`}
            type="button"
            className="smart-pick smart-pick--removable"
            aria-pressed="true"
            onClick={() => onRemove(index)}
          >
            <span>{ruleSummary(rule, playlists)}</span>
            <X aria-hidden="true" />
          </button>
        ))}
      </div>
    </section>
  );
}

function OrderRow({
  facets,
  onPatch,
}: {
  facets: FacetState;
  onPatch: (values: Partial<FacetState>) => void;
}) {
  const limitValues = LIMIT_CHOICES.includes(facets.limit)
    ? LIMIT_CHOICES
    : [...LIMIT_CHOICES, facets.limit].sort((a, b) => a - b);
  const currentCap = facets.perArtist ?? 0;
  const capValues = ARTIST_CAP_CHOICES.includes(currentCap)
    ? ARTIST_CAP_CHOICES
    : [...ARTIST_CAP_CHOICES, currentCap].sort((a, b) => a - b);

  return (
    <div className="smart-order-row">
      {facets.seeds.length > 0 ? (
        <span className="smart-order-badge">Closest sound</span>
      ) : (
        <Select
          aria-label="Sort by"
          value={facets.sort}
          options={smartSorts.map((sort) => ({ value: sort, label: sort }))}
          onChange={(sort) => onPatch({ sort })}
        />
      )}
      <Select
        aria-label="Track limit"
        value={facets.limit}
        options={limitValues.map((limit) => ({ value: limit, label: formatTrackTotal(limit) }))}
        onChange={(limit) => onPatch({ limit })}
      />
      <Select
        aria-label="Per artist limit"
        value={currentCap}
        options={capValues.map((cap) => ({
          value: cap,
          label: cap === 0 ? "Any / artist" : `Max ${cap} / artist`,
        }))}
        onChange={(cap) => onPatch({ perArtist: cap || undefined })}
      />
    </div>
  );
}

function addUniqueSeed(prev: SmartSong[], song: SmartSong) {
  return prev.some((s) => s.libraryTrackId === song.libraryTrackId) ? prev : [...prev, song];
}

function editorLabels(editing: boolean) {
  return editing
    ? { title: "Edit smart playlist", action: "Save", verb: "Updated" }
    : { title: "New smart playlist", action: "Create", verb: "Created" };
}

function Editor({
  options,
  onClose,
  onSaved,
  playlist,
}: { options: SmartOptionsResponse } & Props) {
  const { hasFeature } = useAuth();
  const { loadStaticPlaylists } = useStaticPlaylists();
  const { showSuccess } = useToast();
  const [name, setName] = useState(playlist?.name ?? "");
  const [facets, setFacets] = useState<FacetState>(() => parseRecipeFacets(options.recipe));
  const [seedSongs, setSeedSongs] = useState<SmartSong[]>(options.seeds);

  const library = hasFeature("smartPlaylistFacets") ? options.library : undefined;
  const recipe = useMemo(() => buildRecipeFromFacets(facets), [facets]);
  const state = usePreview(recipe);
  const labels = editorLabels(Boolean(playlist));

  const patch = (values: Partial<FacetState>) => setFacets((prev) => ({ ...prev, ...values }));

  const save = useMutation({
    mutationFn: () =>
      parseResponse(client.$post({ json: { id: playlist?.id, name: name.trim(), recipe } })),
    onSuccess: async (result) => {
      await loadStaticPlaylists();
      showSuccess(`${labels.verb} ${name.trim()}`);
      onSaved(result.playlistId);
      onClose();
    },
  });

  const close = () => {
    if (!save.isPending) onClose();
  };

  const showSoundsLike = options.sound || facets.seeds.length > 0;

  return (
    <SettingsShell
      label="Smart playlist"
      nav={null}
      view="pane"
      onClose={close}
      closeDisabled={save.isPending}
    >
      <SettingsPane
        crumbs={[]}
        title={labels.title}
        backLabel="Back to playlists"
        onBack={close}
        closeLabel="Close editor"
        onClose={close}
        closeDisabled={save.isPending}
        actions={
          <button
            type="button"
            className="btn btn-primary"
            disabled={!state.ready || !name.trim() || save.isPending}
            onClick={() => save.mutate()}
          >
            {labels.action}
          </button>
        }
      >
        <div className="smart-editor">
          <div className="smart-controls">
            <div className="smart-name">
              <input
                aria-label="Playlist name"
                placeholder="Playlist name"
                value={name}
                maxLength={200}
                onChange={(event) => setName(event.target.value)}
              />
            </div>

            {save.error && (
              <StatePanel
                role="alert"
                title={getApiErrorMessage(save.error, "Couldn’t save playlist")}
              />
            )}

            <GenresSection
              selected={facets.genres}
              library={library}
              onToggle={(genre) => patch({ genres: toggleGenre(facets.genres, genre) })}
            />

            <EraSection
              selected={facets.decades}
              library={library}
              onToggle={(decade) => patch({ decades: toggleDecade(facets.decades, decade) })}
            />

            <ListeningSection
              selected={facets.listening}
              library={library}
              onToggle={(id) => patch({ listening: toggleListening(facets.listening, id) })}
            />

            <div className={showSoundsLike ? "smart-inline-grid" : "smart-inline-single"}>
              <ArtistPicker
                artists={facets.artists}
                onAdd={(artist) => patch({ artists: [...facets.artists, artist] })}
                onRemove={(artist) =>
                  patch({ artists: facets.artists.filter((a) => a !== artist) })
                }
              />
              {showSoundsLike && (
                <SeedPicker
                  seeds={facets.seeds}
                  seedSongs={seedSongs}
                  canAdd={options.sound}
                  onAdd={(song) => {
                    setSeedSongs((prev) => addUniqueSeed(prev, song));
                    patch({ seeds: [...facets.seeds, song.libraryTrackId] });
                  }}
                  onRemove={(id) => patch({ seeds: facets.seeds.filter((item) => item !== id) })}
                />
              )}
            </div>

            <SavedRulesSection
              rules={facets.otherRules}
              match={facets.match}
              playlists={options.playlists}
              onRemove={(index) =>
                patch({ otherRules: facets.otherRules.filter((_, i) => i !== index) })
              }
            />

            <OrderRow facets={facets} onPatch={patch} />
          </div>

          <div className="smart-preview">
            <PreviewResult state={state} name={name || labels.title} />
          </div>
        </div>
      </SettingsPane>
    </SettingsShell>
  );
}

export default function SmartPlaylistEditor(props: Props) {
  const { user, hasFeature } = useAuth();
  const id = props.playlist?.id;
  const options = useQuery({
    queryKey: ["smart-options", user?.id, id],
    enabled: hasFeature("smartPlaylists"),
    queryFn: ({ signal }) => parseResponse(client.$get({ query: { id } }, { init: { signal } })),
    gcTime: 0,
    retry: false,
  });
  if (options.data) return <Editor {...props} options={options.data} />;
  return (
    <SettingsShell label="Smart playlist" nav={null} view="pane" onClose={props.onClose}>
      <div className="smart-loading">
        <button type="button" className="btn btn-ghost" onClick={props.onClose}>
          <X aria-hidden="true" />
          Close
        </button>
        {options.isError ? (
          <StatePanel role="alert" title="Couldn’t load options" onRetry={options.refetch} />
        ) : (
          <DotLoader label="Loading your Library" />
        )}
      </div>
    </SettingsShell>
  );
}
