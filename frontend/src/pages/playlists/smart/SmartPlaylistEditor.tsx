import { useState } from "react";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import * as v from "valibot";
import {
  smartRecipeSchema,
  smartSorts,
  type SmartRecipe,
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
import { PlaylistArtworkThumb } from "../../../components/PlaylistArtworkThumb";
import TooltipButton from "../../../components/TooltipButton";
import StatePanel from "../../../components/StatePanel";
import { DotLoader } from "../../../components/DotLoader";
import { Plus, X, Search, Play, Pause, ChevronRight } from "../../../components/icons";
import { SettingsPane, SettingsShell } from "../../Settings/SettingsLayout";
import { formatAlbumDuration, formatDuration } from "../../library/libraryShared";
import { Choice, RulePicker, RuleRow } from "./RulePicker.tsx";
import "./smartPlaylist.css";

const client = staticPlaylistsClient["smart-playlists"];
type Options = InferResponseType<typeof client.$get, 200>;
type Song = Options["seeds"][number];
type Props = {
  playlist?: { id: string; name: string };
  onClose: () => void;
  onSaved: (id: string) => void;
};
const initial: SmartRecipe = {
  match: "all",
  sort: "Recently added",
  seeds: [],
  rules: [],
  limit: 25,
};

function previewLength(tracks: Song[], mobile: boolean) {
  const count = formatTrackTotal(tracks.length);
  if (mobile) return count;
  const duration = formatAlbumDuration(tracks.reduce((total, t) => total + (t.durationMs ?? 0), 0));
  return [count, duration].filter(Boolean).join(" · ");
}

function Preview({ tracks, name, status }: { tracks: Song[]; name: string; status: string }) {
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
  return (
    <>
      <div className="smart-heading">
        {mobile ? (
          <button
            type="button"
            className="btn btn-ghost smart-preview-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            Preview <ChevronRight />
          </button>
        ) : (
          <h3>Preview</h3>
        )}
        <small role="status">{status || previewLength(tracks, mobile)}</small>
        <TooltipButton
          className="btn btn-primary btn-round-lg"
          label={playing ? "Pause preview" : "Play preview"}
          onClick={() =>
            active ? togglePlayPause() : first && playTrack(first, { source, queue })
          }
        >
          {playing ? <Pause /> : <Play />}
        </TooltipButton>
      </div>
      {(!mobile || expanded) && (
        <>
          <TrackList
            variant="compact"
            label="Matching tracks"
            selectionMenu={selection(picks, source)}
            rows={picks.slice(0, all ? undefined : 5).map(({ key, song, queueTrack }, index) => {
              const current = active && currentTrack?.id === queueTrack.id;
              return {
                key,
                number: index + 1,
                title: song.title,
                subtitle: song.artist,
                cover: { src: resolveAuthenticatedApiAssetUrl(song.artworkUrl), label: song.album },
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
          {tracks.length > 5 && (
            <button type="button" className="btn btn-ghost" onClick={() => setAll(!all)}>
              {all ? "Show less" : `Show all ${tracks.length}`}
            </button>
          )}
        </>
      )}
    </>
  );
}

function SongPicker({ seeds, change }: { seeds: number[]; change: (s: Song) => void }) {
  const [input, setInput] = useState("");
  const search = useDebouncedValue(input.trim(), 250);
  const songs = useQuery({
    queryKey: ["smart-songs", search],
    queryFn: ({ signal }) =>
      parseResponse(client.songs.$get({ query: { q: search } }, { init: { signal } })),
    gcTime: 0,
  });
  const rows = songs.data?.tracks.filter((t) => !seeds.includes(t.libraryTrackId));
  return (
    <div className="smart-group">
      <label className="smart-search">
        <Search />
        <input
          type="search"
          aria-label="Find a song"
          placeholder="Search analyzed songs"
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
      </label>
      {songs.isError && (
        <StatePanel role="alert" title="Couldn’t load songs" onRetry={songs.refetch} />
      )}
      {rows?.length === 0 && <StatePanel title="No matching songs" />}
      {rows?.map((song) => (
        <button key={song.id} type="button" className="smart-option" onClick={() => change(song)}>
          <SongLabel song={song} />
          <Plus />
        </button>
      ))}
    </div>
  );
}

function SongLabel({ song }: { song: Song }) {
  return (
    <>
      <PlaylistArtworkThumb
        sizes="40px"
        artworkUrl={resolveAuthenticatedApiAssetUrl(song.artworkUrl)}
        name={song.title}
      />
      <div className="smart-song">
        <strong>{song.title}</strong>
        <small>{song.artist}</small>
      </div>
    </>
  );
}

function PreviewResult({ state, name }: { state: ReturnType<typeof usePreview>; name: string }) {
  const { valid, preview, ready } = state;

  if (preview.isError)
    return <StatePanel role="alert" title="Couldn’t preview tracks" onRetry={preview.refetch} />;
  if (!valid && !preview.data) return <StatePanel title="Finish the rule to preview tracks" />;
  if (!preview.data) return <DotLoader label="Finding tracks" />;
  const pending = valid ? "Updating…" : "Last preview";
  if (!preview.data.tracks.length)
    return (
      <StatePanel
        title="No matching tracks"
        message={ready ? "Try a wider range or remove a rule." : pending}
      />
    );
  return <Preview tracks={preview.data.tracks} name={name} status={ready ? "" : pending} />;
}

function Editor({ options, onClose, onSaved, playlist }: { options: Options } & Props) {
  const { loadStaticPlaylists } = useStaticPlaylists();
  const { showSuccess } = useToast();
  const [name, setName] = useState(playlist?.name ?? "");
  const [recipe, setRecipe] = useState<SmartRecipe>(options.recipe ?? initial);

  const patch = (values: Partial<SmartRecipe>) => setRecipe({ ...recipe, ...values });
  const state = usePreview(recipe);
  const { ready } = state;
  const save = useMutation({
    mutationFn: () =>
      parseResponse(client.$post({ json: { id: playlist?.id, name: name.trim(), recipe } })),
    onSuccess: async (result) => {
      await loadStaticPlaylists();
      showSuccess(`${playlist ? "Updated" : "Created"} ${name.trim()}`);
      onSaved(result.playlistId);
      onClose();
    },
  });
  const close = () => {
    if (!save.isPending) onClose();
  };

  const title = playlist ? "Edit smart playlist" : "New smart playlist";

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
        title={title}
        backLabel="Back to playlists"
        onBack={close}
        closeLabel="Close editor"
        onClose={close}
        closeDisabled={save.isPending}
        actions={
          <button
            type="button"
            className="btn btn-primary"
            disabled={!ready || !name.trim() || save.isPending}
            onClick={() => save.mutate()}
          >
            {playlist ? "Save" : "Create"}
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
            <Rules recipe={recipe} patch={patch} options={options} />
            <Limits recipe={recipe} patch={patch} options={options} />
          </div>
          <div className="smart-preview">
            <PreviewResult state={state} name={name || title} />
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
          <X />
          Close
        </button>
        {options.isError ? (
          <StatePanel role="alert" title="Couldn’t load rules" onRetry={options.refetch} />
        ) : (
          <DotLoader label="Loading rules" />
        )}
      </div>
    </SettingsShell>
  );
}

function usePreview(recipe: SmartRecipe) {
  const valid = v.is(smartRecipeSchema, recipe);
  const draft = useDebouncedValue(recipe, 300);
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
type Controls = { recipe: SmartRecipe; patch: (values: Partial<SmartRecipe>) => void };
function Rules({ recipe, patch, options }: Controls & { options: Options }) {
  const [active, setActive] = useState<number | "picker" | null>(options.recipe ? null : "picker");
  return (
    <>
      {recipe.rules.length > 1 && (
        <Select
          className="smart-condition smart-match"
          aria-label="Match rules"
          value={recipe.match}
          options={[
            { value: "all", label: "Match all rules" },
            { value: "any", label: "Match any rule" },
          ]}
          onChange={(match) => patch({ match })}
        />
      )}
      {recipe.rules.map((rule, i) => (
        <RuleRow
          key={i}
          rule={rule}
          options={options}
          open={active === i}
          onToggle={() => setActive(active === i ? null : i)}
          onRemove={() => {
            setActive(null);
            patch({ rules: recipe.rules.filter((_, j) => j !== i) });
          }}
          onChange={(value) => patch({ rules: recipe.rules.with(i, value) })}
        />
      ))}
      {active === "picker" ? (
        <RulePicker
          options={options}
          onClose={() => setActive(null)}
          onPick={(rule) => {
            setActive(recipe.rules.length);
            patch({ rules: [...recipe.rules, rule] });
          }}
        />
      ) : (
        recipe.rules.length < 32 && (
          <button
            className="btn btn-ghost smart-add"
            type="button"
            onClick={() => setActive("picker")}
          >
            <Plus />
            Add rule
          </button>
        )
      )}
    </>
  );
}
function Seeds({ recipe, patch, options }: Controls & { options: Options }) {
  const [seeds, setSeeds] = useState(options.seeds);
  const [openSongs, setOpen] = useState(false);
  if (!options.sound && !recipe.seeds.length) return null;
  return (
    <>
      <div className="smart-heading">
        <h3>Sounds like</h3>
        {options.sound && recipe.seeds.length < 5 && (
          <button
            type="button"
            className="btn btn-ghost smart-add"
            onClick={() => setOpen(!openSongs)}
          >
            {openSongs ? (
              <>
                <X />
                Close
              </>
            ) : (
              <>
                <Plus />
                Add song
              </>
            )}
          </button>
        )}
      </div>
      <div className="smart-group">
        {recipe.seeds.map((id) => {
          const song = seeds.find((s) => s.libraryTrackId === id);
          return (
            <div key={id} className="smart-seed">
              {song ? <SongLabel song={song} /> : <span>Song unavailable</span>}
              <TooltipButton
                className="btn btn-ghost btn-icon"
                label={`Remove ${song?.title ?? "song"}`}
                onClick={() => patch({ seeds: recipe.seeds.filter((item) => item !== id) })}
              >
                <X />
              </TooltipButton>
            </div>
          );
        })}
      </div>
      {openSongs && (
        <SongPicker
          seeds={recipe.seeds}
          change={(song) => {
            setSeeds([...seeds, song]);
            patch({ seeds: [...recipe.seeds, song.libraryTrackId] });
            setOpen(false);
          }}
        />
      )}
    </>
  );
}
function Limits({ recipe, patch, options }: Controls & { options: Options }) {
  const [open, setOpen] = useState(false);
  const valid = [recipe.limit, recipe.perArtist ?? 1].every(
    (n) => Number.isInteger(n) && n >= 1 && n <= 500,
  );
  return (
    <>
      <button
        type="button"
        className="smart-summary smart-order"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span>Order &amp; limits</span>
        <strong>
          {valid
            ? [
                recipe.seeds.length ? "Closest sound" : recipe.sort,
                formatTrackTotal(recipe.limit),
                recipe.perArtist && recipe.perArtist + " per artist",
              ]
                .filter(Boolean)
                .join(" · ")
            : "Check limits"}
        </strong>
        <ChevronRight aria-hidden="true" />
      </button>
      <div className="smart-limits" hidden={!open}>
        {!recipe.seeds.length && (
          <div className="smart-heading">
            Sort by
            <Choice
              label="Sort by"
              value={recipe.sort}
              values={smartSorts}
              onChange={(sort) => patch({ sort })}
            />
          </div>
        )}
        <label className="smart-heading">
          {recipe.seeds.length ? "Keep the closest" : "Track limit"}
          <input
            className="input"
            type="number"
            aria-label="Track limit"
            min={1}
            max={500}
            value={recipe.limit || ""}
            onChange={(e) => patch({ limit: Number(e.target.value) })}
          />
        </label>
        <label className="smart-heading">
          Per artist
          <input
            className="input"
            type="number"
            min={1}
            max={500}
            placeholder="No limit"
            value={recipe.perArtist ?? ""}
            onChange={(e) =>
              patch({ perArtist: e.target.value ? Number(e.target.value) : undefined })
            }
          />
        </label>
        {!valid && <small role="status">Choose a whole number from 1 to 500.</small>}
        <Seeds recipe={recipe} patch={patch} options={options} />
      </div>
    </>
  );
}
