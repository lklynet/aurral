export type SettingValue = string | number | boolean;

export type PluginHostFeature =
  | "pages"
  | "albumGroupPages"
  | "userAccess"
  | "actionResults"
  | "actionForms"
  | "personalSettings"
  | "sections"
  | "homePages"
  | "search"
  | "libraryEvents"
  | "playbackEvents"
  | "playerControl"
  | "libraryArtwork"
  | "downloadReview";

export type PluginSectionPlacement = "artist" | "album" | "playlist" | "discover";
export type PluginSearchKind = "page" | "track" | "artist" | "album" | "playlist";

export interface UserApi {
  url: string;
  key: string;
  scope: "read" | "act";
}

export interface Base {
  settings: Record<string, SettingValue>;
  libraryFolder: string;
  dataFolder: string;
  hostFeatures: PluginHostFeature[];
  api?: { url: string; key: string };
}

export interface User {
  id: number;
  username: string;
  role: "admin" | "user";
}

export interface ListenerContext {
  user: User;
  userSettings: Record<string, SettingValue>;
  userApi?: UserApi;
}

export interface SelectOption {
  value: string;
  label: string;
}

export interface FormField {
  key: string;
  label: string;
  type: "text" | "password" | "number" | "boolean" | "tags" | "select";
  required?: boolean;
  help?: string;
  placeholder?: string;
  default?: SettingValue;
  suggest?: boolean;
  min?: number;
  max?: number;
  step?: number;
  maxLength?: number;
  pattern?: string;
  options?: SelectOption[];
}

export type AdminSettingField =
  | FormField
  | (Omit<FormField, "type"> & {
      type: "folder";
    });

export interface ConfirmPrompt {
  title?: string;
  message: string;
  label?: string;
  destructive?: boolean;
}

export type PluginDestination =
  | { type: "page"; page: string }
  | { type: "album"; albumId?: number; releaseGroupMbid?: string }
  | { type: "artist"; artistId?: number; mbid?: string }
  | { type: "playlist"; playlistId: string }
  | { type: "playlistPreview"; url: string }
  | { type: "url"; url: string };

export interface PluginItemAction {
  id: string;
  label: string;
  confirm?: ConfirmPrompt;
  payload?: Record<string, SettingValue>;
}

export interface PluginSectionItem {
  id: string;
  title: string;
  label?: string;
  detail?: string;
  meta?: string;
  artworkUrl?: string | null;
  artworkAlbumId?: number;
  trackIds?: number[];
  destination?: PluginDestination;
  actions?: PluginItemAction[];
}

export interface PluginSectionMore {
  label?: string;
  destination: PluginDestination;
}

interface SectionBase {
  id?: string;
  title?: string;
  detail?: string;
  more?: PluginSectionMore;
}

export type PluginSection =
  | (SectionBase & { type: "featured"; items: PluginSectionItem[] })
  | (SectionBase & { type: "recordings"; items: PluginSectionItem[] })
  | (SectionBase & { type: "links"; items: PluginSectionItem[] })
  | (SectionBase & { type: "cards"; shape?: "square" | "round"; items: PluginSectionItem[] })
  | (SectionBase & {
      type: "text";
      body?: string;
      items?: { id?: string; label?: string; value: string }[];
    })
  | (SectionBase & {
      type: "form";
      actionId: string;
      submitLabel?: string;
      confirm?: ConfirmPrompt;
      fields: FormField[];
      values?: Record<string, SettingValue>;
    });

export interface PluginPageHeader {
  title: string;
  label?: string;
  detail?: string;
  artworkUrl?: string | null;
  artworkAlbumId?: number;
  destination?: PluginDestination;
  trackIds?: number[];
  actions?: PluginItemAction[];
}

export interface PluginPage {
  header: PluginPageHeader;
  sections: PluginSection[];
}

export interface PluginSectionsResponse {
  sections: PluginSection[];
}

export type PluginSearchItem =
  | {
      type: "page";
      id: string;
      title: string;
      detail?: string;
      artworkUrl?: string | null;
      page: string;
    }
  | {
      type: "track";
      id: string;
      title: string;
      artist: string;
      album?: string;
      durationMs?: number | null;
      mbid?: string | null;
      artistMbid?: string | null;
      albumMbid?: string | null;
      trackId?: number | null;
      artworkUrl?: string | null;
      previewUrl?: string | null;
    }
  | {
      type: "artist";
      id: string;
      name: string;
      mbid?: string | null;
      artistId?: number | null;
      detail?: string;
      artworkUrl?: string | null;
    }
  | {
      type: "album";
      id: string;
      title: string;
      artist: string;
      releaseGroupMbid?: string | null;
      albumId?: number | null;
      year?: number | null;
      detail?: string;
      artworkUrl?: string | null;
    }
  | {
      type: "playlist";
      id: string;
      name: string;
      detail?: string;
      trackCount?: number | null;
      artworkUrl?: string | null;
      url: string;
    };

export interface PlaylistTrack {
  path: string;
  title: string;
  artist: string;
  album?: string;
  durationMs?: number;
  mbid?: string;
}

export interface Playlist {
  id: string;
  name: string;
  kind: "playlist" | "flow";
  file: string | null;
  tracks: PlaylistTrack[];
}

export interface LibraryTrack {
  id: number;
  path: string | null;
  title: string;
  artist: string | null;
  album: string | null;
  durationMs: number | null;
  mbid: string | null;
  trackNumber: number | null;
  discNumber: number | null;
}

export interface Album {
  id: number;
  title: string;
  artist: string | null;
  mbid: string | null;
  releaseGroupMbid: string | null;
  year: number | null;
  tracks: LibraryTrack[];
}

// An album outside the Library has no id, mbid, year or tracks.
export interface AlbumSectionTarget {
  id: number | null;
  title: string;
  artist: string | null;
  mbid: string | null;
  releaseGroupMbid: string | null;
  year: number | null;
  tracks: LibraryTrack[];
}

export interface AlbumGroup {
  label?: string;
  title: string;
  detail?: string;
  page?: string;
  tracks: { trackId: number; title?: string; number?: string; artist?: string }[];
}

export interface Artist {
  id: number;
  name: string;
  mbid: string | null;
  albums: { id: number; title: string; mbid: string | null; year: number | null }[];
}

export interface ArtistSectionTarget {
  id: number | null;
  name: string;
  mbid: string | null;
  albums: { id: number; title: string; mbid: string | null; year: number | null }[];
}

export type PluginRefreshTarget = "page" | "library" | "playlists" | { section: string };

export interface PluginPlaybackAction {
  mode: "play" | "queueNext" | "addToQueue";
  trackIds: number[];
  label?: string;
}

export type ActionAnswer = {
  message?: string;
  links?: { title: string; url: string; subtitle?: string; timestamp?: number }[];
  open?: string;
  destination?: PluginDestination;
  playback?: PluginPlaybackAction;
  refresh?: PluginRefreshTarget;
} | void;

export type PlaylistActionInput = Base & ListenerContext & { playlist: Playlist };
export type AlbumActionInput = Base & ListenerContext & { album: AlbumSectionTarget };
export type ArtistActionInput = Base & ListenerContext & { artist: Artist };
export type TrackActionInput = Base & ListenerContext & { tracks: LibraryTrack[] };
export type PlaylistsActionInput = Base & ListenerContext;
export type PageActionInput = Base &
  ListenerContext &
  ({ page: string; placement?: never } | { placement: PluginSectionPlacement; page?: never }) & {
    sectionId?: string;
    itemId?: string;
    payload?: Record<string, SettingValue>;
  };

export interface PlaybackSnapshot {
  status: "playing" | "paused" | "stopped" | "disconnected";
  device: {
    id: string;
    name: string;
    kind: "web" | "desktop" | "mobile";
    outputLabel: string | null;
  } | null;
  track: {
    entryId: string;
    id: string;
    title: string;
    artist: string;
    album: string;
    durationMs: number | null;
    isPreview: boolean;
    libraryTrackId: string | number | null;
    libraryAlbumId: string | number | null;
    libraryArtistId: string | number | null;
    artistMbid: string | null;
    albumMbid: string | null;
    trackMbid: string | null;
  } | null;
  position: number;
  duration: number;
  volume: number;
  muted: boolean;
  isShuffleEnabled: boolean;
  repeatMode: "off" | "all" | "one" | "smart";
  updatedAt: number;
}

export interface Events {
  "playlist.created": {
    playlist: {
      id: string;
      name: string;
      kind: "playlist" | "flow";
      ownerUserId: number | null;
    };
  };
  "playlist.changed": { playlist: Playlist & { title: string } };
  "playlist.removed": { playlist: { title: string } };
  "album.added": {
    album: {
      id: number;
      title: string;
      artist: string | null;
      mbid: string | null;
      releaseGroupMbid: string | null;
      year: number | null;
    };
  };
  "album.removed": {
    album: {
      id: number;
      title: string;
      artist: string | null;
      mbid: string | null;
      releaseGroupMbid: string | null;
    };
  };
  "track.played": {
    user: { id: number; username: string | null };
    track: {
      id: string;
      title: string;
      artist: string;
      album: string | null;
      durationMs: number | null;
      artistMbid: string | null;
      albumMbid: string | null;
      trackMbid: string | null;
    };
    playedAt: number;
    source: string;
  };
  "download.queued": {
    jobId: string;
    track: {
      title: string;
      artist: string;
      album: string | null;
      mbid: string | null;
    };
  };
  "download.finished": {
    track: {
      title: string | null;
      artist: string | null;
      album: string | null;
      mbid: string | null;
      path: string;
    };
    source: string | null;
  };
  "download.failed": {
    jobId: string;
    error: string | null;
    track: {
      title: string;
      artist: string;
      album: string | null;
      mbid: string | null;
    };
  };
  "playback.changed": PlaybackSnapshot & {
    user: { id: number; username: string | null };
    revision: number;
  };
  notification: {
    kind: "discovery.updated" | "flow.done" | "request.made" | "request.available" | "artist.added";
    title: string;
    message: string;
    [detail: string]: unknown;
  };
}

export type EventInput<Name extends keyof Events> = Base & { event: Name } & Events[Name];

export interface TrackRequest {
  artist: string | null;
  title: string | null;
  album: string | null;
  durationMs: number | null;
  artistMbid: string | null;
  albumMbid: string | null;
  releaseMbid: string | null;
  trackMbid: string | null;
  releaseYear: number | null;
  trackNumber: number | null;
  discNumber: number | null;
}

export interface AlbumRequest {
  artist: string | null;
  title: string | null;
  releaseMbid: string | null;
  releaseGroupMbid: string | null;
  tracks: {
    title: string;
    trackNumber: number;
    discNumber: number;
    durationMs: number | null;
  }[];
}

export interface TrackResult {
  id: string;
  title: string;
  artist: string;
  album?: string | null;
  durationMs?: number | null;
  format?: string | null;
  bitrate?: number | null;
  data?: unknown;
}

export interface AlbumResult {
  id: string;
  title: string;
  artist: string;
  year?: number | null;
  trackCount?: number | null;
  format?: string | null;
  bitrate?: number | null;
  data?: unknown;
}

export type Pending = { pending: string };

export type QualityTier =
  | "flac-hires"
  | "flac-standard"
  | "mp3-320"
  | "m4a-320"
  | "mp3-256"
  | "m4a-256"
  | "mp3-192"
  | "m4a-192"
  | "mp3-128"
  | "m4a-128";

export type Upgrade = { currentTier: QualityTier | null } | null;

export interface DownloadReview {
  reason: string;
  details?: { label: string; value: string }[];
}

type DownloadedTrack = { path: string; review?: DownloadReview };

export interface DownloadSource {
  search?(
    input: Base & { track: TrackRequest; upgrade: Upgrade; input?: string },
  ): TrackResult[] | Promise<TrackResult[]>;
  download?(
    input: Base & { result: TrackResult; directory: string },
  ): DownloadedTrack | Pending | Promise<DownloadedTrack | Pending>;
  searchAlbum?(
    input: Base & { album: AlbumRequest; upgrade: Upgrade; input?: string },
  ): AlbumResult[] | Promise<AlbumResult[]>;
  downloadAlbum?(
    input: Base & { result: AlbumResult; album: AlbumRequest; directory: string },
  ): Pending | void | Promise<Pending | void>;
  listFiles?(
    input: Base & { id: string },
  ): { path: string; size: number }[] | null | Promise<{ path: string; size: number }[] | null>;
  keepFiles?(input: Base & { id: string; paths: string[] }): unknown;
  status?(
    input: Base & { id: string; directory: string },
  ):
    | { done: boolean; path?: string; filed?: number; review?: DownloadReview }
    | Promise<{ done: boolean; path?: string; filed?: number; review?: DownloadReview }>;
  discard?(input: Base & { id: string }): unknown;
}

export interface ImportedPlaylist {
  name: string;
  canonicalUrl?: string;
  artworkUrl?: string | null;
  tracks: {
    artist: string;
    title: string;
    album?: string | null;
    durationMs?: number | null;
    mbid?: string | null;
  }[];
}

type Answer<Value> = Value | Promise<Value>;

type ActionTargetInput =
  | PlaylistActionInput
  | PlaylistsActionInput
  | AlbumActionInput
  | ArtistActionInput
  | TrackActionInput
  | PageActionInput;

export type ActionInput = ActionTargetInput & {
  input?: string;
  values?: Record<string, SettingValue>;
};
export type SuggestInput = ActionTargetInput & { query: string; field?: string };

type ActionHandler = {
  handle(input: ActionInput): Answer<ActionAnswer>;
}["handle"];

export interface PluginSectionsHandlers {
  artist?(
    input: Base & ListenerContext & { artist: ArtistSectionTarget },
  ): Answer<PluginSectionsResponse | null>;
  album?(
    input: Base & ListenerContext & { album: AlbumSectionTarget },
  ): Answer<PluginSectionsResponse | null>;
  playlist?(
    input: Base & ListenerContext & { playlist: Playlist },
  ): Answer<PluginSectionsResponse | null>;
  discover?(input: Base & ListenerContext): Answer<PluginSectionsResponse | null>;
}

export interface AurralPlugin {
  test?(input: Base): Answer<{ message?: string } | void>;
  actions?: Record<string, ActionHandler>;
  suggest?: Record<string, (input: SuggestInput) => Answer<string[]>>;
  events?: { [Name in keyof Events]?: (input: EventInput<Name>) => Answer<unknown> };
  downloadSource?: DownloadSource;
  importList?: { fetch(input: Base & { url: string }): Answer<ImportedPlaylist> };
  radio?(
    input: Base &
      ListenerContext & { seed: { trackId: number; trackIds: number[] }; count: number },
  ): Answer<{ trackIds: number[] } | null>;
  albumGroups?(
    input: Base & ListenerContext & { album: Album },
  ): Answer<{ tab: string; groups: AlbumGroup[] } | null>;
  page?(input: Base & ListenerContext & { page: string }): Answer<PluginPage | null>;
  sections?: PluginSectionsHandlers;
  search?(input: Base & ListenerContext & { query: string }): Answer<PluginSearchItem[]>;
  scheduled?(input: Base): Answer<unknown>;
}
