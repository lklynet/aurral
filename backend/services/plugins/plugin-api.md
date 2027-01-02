**Plugins are in beta.** This API can change in any Aurral release until plugins reach a stable release, and a change can break plugins that work today. Expect to update your plugin when Aurral changes.

A plugin is a folder with two files, `manifest.json` and `index.js`. The manifest says what the plugin adds. `index.js` is an ES module whose default export has the functions Aurral calls.

A plugin works in two directions. Aurral calls it from menus, plugin pages, contextual sections, search, events, schedules, song radio, album groups, download sources, or playlist imports. With `userAccess`, a plugin can call Aurral's API as the active listener (non-admin). With `apiAccess`, it can call Aurral's API as an admin.

Aurral runs each plugin in its own Node process. It starts the process on the first call and stops it after 5 idle minutes. Bundle every package into `index.js`, because Aurral doesn't install any. Node's built-in modules and `fetch` are available. Plugins return typed data; Aurral renders all UI with native components and never executes plugin JavaScript in the client.

## How a call works

Aurral calls one function with one object and waits for its answer.

- Every input has `settings` (shared admin values from the plugin's page), `libraryFolder` (the path of the Library folder), `dataFolder` (a folder for the plugin's own files, kept between calls and updates and deleted when the plugin is removed), and `hostFeatures` (the list of optional host capabilities this Aurral supports).
- Listener-initiated calls (`actions`, `suggest`, `page`, `sections`, `search`, `albumGroups`, `radio`) also receive `user` (`id`, `username`, `role`) and `userSettings` (that listener's personal settings from **Settings > My plugins**). With `userAccess`, they also receive a short-lived `userApi` token scoped to that listener and call.
- With `apiAccess`, every call also has `api`. See [Aurral's API](#aurrals-api).
- Return the answer the function's section describes. Aurral checks every answer. An answer it can't read counts as a failure and the error names the field.
- Throw an `Error` to fail a call. Its message shows in Aurral with the plugin's name. Thrown errors are expected, for example when a service is down.
- A crash, a timeout, or an answer Aurral can't read counts as broken. After 3 in a row, Aurral turns the plugin off.
- Anything the plugin writes to the console goes to the Aurral log under `plugin:<id>`.

## manifest.json

```json
{
  "id": "send-to-box",
  "name": "Send to Box",
  "version": "1.0.0",
  "api": 2,
  "requires": ["personalSettings"],
  "description": "Sends playlists to Box.",
  "repository": "https://github.com/you/aurral-send-to-box",
  "uses": ["box.example.com"],
  "settings": [
    { "key": "url", "label": "Box URL", "type": "text", "required": true },
    { "key": "token", "label": "Token", "type": "password", "required": true }
  ],
  "personalSettings": [{ "key": "username", "label": "Box username", "type": "text" }],
  "test": true,
  "actions": [{ "id": "send", "label": "Send to Box", "target": "playlist" }],
  "events": ["playlist.changed"],
  "downloadSource": null,
  "importList": null,
  "radio": false,
  "albumGroups": false,
  "pages": false,
  "sections": [],
  "search": false,
  "schedule": null,
  "apiAccess": false,
  "userAccess": false,
  "playerControl": false
}
```

| Field              | Use                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`               | Lowercase letters, numbers, and `-`. The folder has the same name.                                                                                                                                                                                                                                                                                                                                       |
| `name`             | Shown in Settings, menus, pages, search provenance, and errors.                                                                                                                                                                                                                                                                                                                                          |
| `version`          | Shown on the plugin's page.                                                                                                                                                                                                                                                                                                                                                                              |
| `api`              | Use `2` for plugins that depend on host features. Existing API 1 plugins still work.                                                                                                                                                                                                                                                                                                                     |
| `requires`         | Optional list of host feature names this plugin needs (e.g. `["pages", "userAccess", "sections"]`). Hosts that understand `requires` reject unknown features. Supported values: `pages`, `albumGroupPages`, `userAccess`, `actionResults`, `actionForms`, `personalSettings`, `sections`, `homePages`, `search`, `libraryEvents`, `playbackEvents`, `playerControl`, `libraryArtwork`, `downloadReview`. |
| `description`      | One or two sentences for the plugin's page.                                                                                                                                                                                                                                                                                                                                                              |
| `repository`       | An `https` link. Aurral links to it when the plugin fails, so people report plugin bugs to you.                                                                                                                                                                                                                                                                                                          |
| `uses`             | Up to 10 short notes on what the plugin reads or connects to, like `plex.tv` or `Your plays`. Shown before install.                                                                                                                                                                                                                                                                                      |
| `settings`         | Shared admin fields for the plugin's page. `type` is `text`, `password`, `number`, `boolean`, `tags`, `select`, or `folder` (admin-only server folder picker). See [Fields and settings](#fields-and-settings).                                                                                                                                                                                          |
| `personalSettings` | Optional per-listener fields shown under **Settings > My plugins**. Supports `text`, `password`, `number`, `boolean`, `tags`, and `select` (never `folder`). Stored encrypted per user, never shared across listeners.                                                                                                                                                                                   |
| `test`             | `true` when `index.js` exports `test`. The plugin's page then shows a **Test** button.                                                                                                                                                                                                                                                                                                                   |
| `actions`          | Menu and page actions. See [Actions](#actions).                                                                                                                                                                                                                                                                                                                                                          |
| `events`           | Events the plugin receives. See [Events](#events).                                                                                                                                                                                                                                                                                                                                                       |
| `priority`         | `1` to `1000`: where a new plugin starts among download sources, lower first. Default is 30.                                                                                                                                                                                                                                                                                                             |
| `downloadSource`   | `{}` for a track source, with optional `albums`, `tracks`, `files`, `upgrades`, `keeps`, and `input`. See [Download sources](#download-sources).                                                                                                                                                                                                                                                         |
| `importList`       | `{ "label": "Setlist.fm", "hosts": ["setlist.fm"] }` to import playlists from links on those hosts. See [Import lists](#import-lists).                                                                                                                                                                                                                                                                   |
| `radio`            | `true` to pick tracks for a song's radio, or `{ "multiTrackSeed": true }` to also pick them for albums and playlists. See [Song radio](#song-radio).                                                                                                                                                                                                                                                     |
| `albumGroups`      | `true` to group an album's tracks under headings (with optional links to plugin pages). See [Album groups](#album-groups).                                                                                                                                                                                                                                                                               |
| `pages`            | `true`, or `{ "home": { "title": "Works", "page": "home", "description": "Browse classical works" } }` to render native plugin pages and an optional home page in Library/Sidebar. See [Plugin pages](#plugin-pages).                                                                                                                                                                                    |
| `sections`         | List of placements where the plugin contributes sections: any of `artist`, `album`, `playlist`, `discover`. See [Contextual sections](#contextual-sections).                                                                                                                                                                                                                                             |
| `search`           | `true`, or `{ "label": "Classical", "kinds": ["page", "track", "artist", "album", "playlist"] }` to appear in unified Search. See [Search](#search).                                                                                                                                                                                                                                                     |
| `schedule`         | `"15m"`, `"1h"`, `"6h"`, or `"24h"` to run `scheduled` that often. See [Schedules](#schedules).                                                                                                                                                                                                                                                                                                          |
| `userAccess`       | `true` to receive a short-lived `userApi` token scoped to the active listener on listener-initiated calls. See [Listener API access](#listener-api-access).                                                                                                                                                                                                                                              |
| `playerControl`    | `true` to issue transport or queueing commands via `/api/player/commands`. Requires `userAccess` or `apiAccess`. See [Player control](#player-control).                                                                                                                                                                                                                                                  |
| `apiAccess`        | `true` to get a key to Aurral's API acting as an admin. See [Aurral's API](#aurrals-api).                                                                                                                                                                                                                                                                                                                |

Use `"api": 2` with `requires` when a feature is essential. Servers that predate `requires` ignore unfamiliar fields on API 1 manifests, but reject API 2 before running the plugin. Keep `"api": 1` for plugins that work on those servers. Check `hostFeatures` before using optional features and treat an absent list as empty.

Each capability can be turned off on its own in **Settings > Plugins**, so keep them independent. When personal settings are off, the plugin receives an empty `userSettings` object. Saved values become available again when the admin turns them back on.

## Fields and settings

Shared `settings`, listener `personalSettings`, action `fields`, and page `form` sections share one field definition shape:

| Field                   | Use                                                                                                                                      |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `key`                   | Letters, numbers, `-`, or `_` (starts with a letter, up to 40 chars).                                                                    |
| `label`                 | Display label (up to 60 chars).                                                                                                          |
| `type`                  | `text`, `password`, `number`, `boolean`, `tags`, `select`, or `folder` (`folder` is allowed only in admin `settings`).                   |
| `required`              | Boolean. Required admin `settings` must be filled before the plugin turns on. Required form/action fields are checked before submission. |
| `help`                  | Optional helper line (up to 300 chars).                                                                                                  |
| `placeholder`           | Optional placeholder text (up to 60 chars).                                                                                              |
| `default`               | Optional initial value (`string`, `number`, or `boolean`).                                                                               |
| `suggest`               | For `text` fields on actions/forms: `true` calls `suggest.<actionId>` with `{ ..., field, query }`.                                      |
| `min` / `max` / `step`  | Optional numeric bounds for `number` fields.                                                                                             |
| `maxLength` / `pattern` | Optional string length and regex validation for `text` / `password` fields.                                                              |
| `options`               | Required for `select` fields: array of `{ "value": "...", "label": "..." }` (1 to 100 items).                                            |

Admin `tags` settings store comma-separated values. They suggest genres by default. Set `suggestions` to a list of up to 200 entries (60 characters each, no commas) or `[]` to turn suggestions off. People can still add their own entries.

Secrets (`type: "password"`) are encrypted at rest and never returned in API responses or logs. Listeners manage their own `personalSettings` in **Settings > My plugins** and can clear/disconnect them at any time. Personal data is deleted automatically if the user is deleted or the plugin is uninstalled.

## index.js

```js
export default {
  async test({ settings }) {
    const response = await fetch(`${settings.url}/ping`);
    if (!response.ok) throw new Error(`Box answered ${response.status}`);
    return { message: "Connected to Box" };
  },
  actions: {
    async send({ settings, user, playlist }) {
      await fetch(`${settings.url}/playlists`, {
        method: "POST",
        headers: { Authorization: `Bearer ${settings.token}` },
        body: JSON.stringify({ name: playlist.name, tracks: playlist.tracks }),
      });
      return { message: `Sent ${playlist.tracks.length} tracks to Box` };
    },
  },
};
```

Each manifest entry needs its exported function: `test`, `actions.<id>`, `events["<event>"]`, `downloadSource.*`, `importList.fetch`, `radio`, `albumGroups`, `page`, `sections.<placement>`, `search`, or `scheduled`. A missing function counts as broken.

## Test

`test({ settings, libraryFolder, dataFolder, hostFeatures, api })` checks the plugin's settings, usually by calling its service. Return `{ message }` or nothing. Throw to report a problem. It has 30 seconds. `test` never receives `userApi`.

## Actions

```json
{
  "id": "favorite",
  "label": "Save as favorite",
  "target": "page",
  "admin": false,
  "background": false,
  "confirm": {
    "title": "Remove favorite?",
    "message": "This removes the saved pick.",
    "destructive": true
  }
}
```

An action is a menu entry, a page/section row button, or a page `form` submit handler. `target` sets where it appears and what it receives:

| `target`    | Shows in                                         | Receives                                                            |
| ----------- | ------------------------------------------------ | ------------------------------------------------------------------- |
| `playlist`  | Playlist and flow menus                          | `playlist`                                                          |
| `playlists` | The Playlists page's Create playlist menu        | nothing extra                                                       |
| `album`     | Library album menus and every album page         | `album`                                                             |
| `artist`    | Library artist menus                             | `artist`                                                            |
| `track`     | Library, playlist, queue, and player track menus | `tracks`                                                            |
| `page`      | Page headers, section rows, and `form` sections  | `page` or `placement`, optional `sectionId`, `itemId` and `payload` |

For a `page` action on a standalone plugin page, the handler receives the page key in `page`. When embedded in another view, it receives `placement` instead, one of `artist`, `album`, `playlist` or `discover`. The same rule applies to forms and suggestions. Set a section `id` to receive `sectionId`, and use a row’s action payload to identify the item you want to act on.

Every action also receives `user`, `userSettings`, and (when `userAccess` is enabled) `userApi` with `scope: "act"`. Set `"admin": true` to show it only to admins.

### Prompts, forms, and confirmations

- **Quick single text prompt**: Set `"input": { "label": "Game", "placeholder": "Gloomhaven", "suggest": true }`. The action receives trimmed `input`.
- **Multi-field prompt**: Set `"fields": [...]` (using the shared field definitions above, up to 20 fields). The action receives `values` (a map of `key -> value`).
- **Confirmation**: Set `"confirm": { "title": "...", "message": "...", "label": "...", "destructive": false }` to require confirmation before running.
- **Suggestions**: Export `suggest.<actionId>` receiving `{ ...target, query, field? }` and returning up to 10 strings (10s timeout; failures never count toward turning the plugin off).

### Action results

Return an `ActionAnswer` object (or nothing). A foreground action has 2 minutes; a `"background": true` action has up to 30 minutes.

| Field         | Effect                                                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `message`     | Toast text (or dialog heading with `links`). Up to 500 characters.                                                                         |
| `destination` | Foreground only. Navigate to a typed [Destination](#destinations) (plugin page, album, artist, playlist, playlist preview, or public URL). |
| `playback`    | Foreground only. `{ mode: "play"                                                                                                           | "queueNext" | "addToQueue", trackIds: number[], label?: string }` (1 to 200 Library track IDs). Aurral resolves playable files in order and sends them to the listener's player. |
| `open`        | Foreground only. Public HTTP/HTTPS URL to open in a new tab.                                                                               |
| `links`       | Foreground only. Up to 20 `{ title, url, subtitle?, timestamp? }` entries to open in a link picker dialog.                                 |
| `refresh`     | Optional refresh hint: `"page"`, `"library"`, `"playlists"`, or `{ "section": "<sectionId>" }`.                                            |

Return **at most one primary effect** (`destination`, `playback`, or `open`/`links`). You may combine `message` and `refresh` with any effect. Background actions only show `message` and trigger `refresh`; they never steal focus, navigate, or start playback.

### Action target shapes

- **playlist**: `id`, `name`, `kind` (`playlist` or `flow`), `file`, and `tracks` (`path`, `title`, `artist`, optional `album`, `durationMs`, `mbid`).
- **album**: `id`, `title`, `artist`, `mbid`, `releaseGroupMbid`, `year`, and `tracks`. For an album that isn't in the Library, `id`, `mbid` and `year` are null and `tracks` is empty. Aurral 3.6.0 and earlier only send Library albums.
- **artist**: `id`, `name`, `mbid`, and `albums` (`id`, `title`, `mbid`, `year`).
- **tracks**: each has `id`, `path`, `title`, `artist`, `album`, `durationMs`, `mbid`, `trackNumber`, `discNumber`. Multi-select sends up to 500 selected Library tracks.
- **page**: `page` (opaque page key string), plus optional `itemId` (when triggered from a section item button) and `payload` (key/value map from the button's `payload`).

## Destinations

Destinations are typed navigation targets shared across plugin pages, contextual sections, and action results:

```ts
type PluginDestination =
  | { type: "page"; page: string } // opens /plugins/<this-plugin>/<page>
  | { type: "album"; albumId?: number; releaseGroupMbid?: string } // native Album view
  | { type: "artist"; artistId?: number; mbid?: string } // native Artist view
  | { type: "playlist"; playlistId: string } // native Playlist view
  | { type: "playlistPreview"; url: string } // previews via this plugin's importList before saving
  | { type: "url"; url: string }; // external public HTTP/HTTPS URL
```

- Page keys (`page`) use letters, numbers, `/`, `_`, `.`, `:`, or `-` (no `..` or `//`, up to 200 chars). Aurral always namespaces them to the owning plugin.
- `playlistPreview` only works when the same plugin declares `importList` and `url` is an HTTPS URL on one of its declared `hosts`. Clicking it previews tracks via `importList.fetch` with an optional track limit and creates zero downloads until the listener explicitly clicks **Save playlist**.

## Album groups

Set `"albumGroups": true` and export `albumGroups({ user, userSettings, userApi, album })`. Return `{ tab, groups }` or `null`:

```js
export default {
  async albumGroups({ album }) {
    return {
      tab: "By work",
      groups: [
        {
          label: "Ludwig van Beethoven",
          title: "Symphony No. 1 in C Major, Op. 21",
          page: "works/beethoven-1",
          tracks: [
            { trackId: 41, number: "I", title: "Adagio molto - Allegro con brio" },
            { trackId: 42, number: "II", title: "Andante cantabile con moto" },
          ],
        },
      ],
    };
  },
};
```

- Each group heading gets a native **Play** button that queues only that group's available tracks in displayed order. Clicking an individual track still plays the album as usual.
- Optional `page` links the group heading straight to `/plugins/<pluginId>/<page>` when the plugin also has `pages` enabled.
- `albumGroups` has a 5-second timeout. When more than one plugin provides album groups, Aurral asks the first by id.

## Plugin pages

Set `"pages": true` (or `"pages": { "home": { "title": "Classical", "page": "home", "description": "Browse works and performances" } }`) and export `page({ user, userSettings, userApi, page })`.

Return `{ header, sections }` or `null` (which shows a native 404 state). Timeout is 5 seconds. Limits: up to 12 sections, 50 items per section (6 for `featured`), 200 `trackIds` per item, 1,000 unique `trackIds` per page, 3 row actions per item, 512 KiB total payload.

### Header

`header` has `title` (required), optional `label`, `detail`, `artworkUrl` (public URL, automatically served through Aurral's image proxy), `artworkAlbumId`, `destination`, `trackIds` (adds a Play button to the page header), and `actions` (up to 3 buttons referencing declared `actions`).

Set `artworkAlbumId` to a Library album's `id` to show that album's cover. It works in the header and in section items, and wins over `artworkUrl` while the album is in the Library. To require it, add `libraryArtwork` to `requires`.

### Section types

Every section accepts optional `id`, `title`, `detail`, and `more: { label?, destination }`.

| `type`       | Use                                                                                                                                                                                                   |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `featured`   | Up to 6 prominent hero/highlight items (e.g. favorite recording of a work).                                                                                                                           |
| `recordings` | Playable track-group rows with duration, available/missing track indicator, Play/Queue buttons, and up to 3 row actions.                                                                              |
| `links`      | Compact scannable list rows (e.g. concert setlists, movements, related pages, external links).                                                                                                        |
| `cards`      | Artwork grid (`shape: "square"` default or `"round"` for artists/composers).                                                                                                                          |
| `text`       | Editorial notes (`body`, up to 4000 chars) and/or key/value facts (`items: [{ label?, value }]`, up to 30).                                                                                           |
| `form`       | Stateful controls rendered natively on the page (`actionId`, `fields`, optional `values`, `submitLabel`, `confirm`). Submitting invokes `actions.<actionId>` with `values` and the page or placement. |

### Classical work page example

```js
export default {
  async page({ page }) {
    if (page !== "works/beethoven-1") return null;
    return {
      header: { title: "Symphony No. 1 in C Major", label: "Ludwig van Beethoven" },
      sections: [
        {
          type: "recordings",
          title: "In your Library",
          items: [
            {
              id: "performance-1",
              title: "Vienna Philharmonic",
              detail: "Leonard Bernstein",
              trackIds: [41, 42, 43, 44],
              actions: [{ id: "favorite", label: "Save as favorite" }],
            },
            {
              id: "performance-2",
              title: "Berlin Philharmonic",
              detail: "Herbert von Karajan",
              trackIds: [91, 92, 93, 94],
            },
          ],
        },
      ],
    };
  },
  actions: {
    async favorite({ user, page, itemId }) {
      return { message: "Favorite saved", refresh: "page" };
    },
  },
};
```

### Setlists tour page example

```js
export default {
  async page({ page }) {
    if (page !== "tours/radiohead-2025") return null;
    return {
      header: { title: "Radiohead", detail: "2025 tour" },
      sections: [
        {
          type: "links",
          title: "Shows",
          items: [
            {
              id: "34cc517",
              title: "Royal Arena",
              detail: "Copenhagen, Denmark",
              destination: {
                type: "playlistPreview",
                url: "https://www.setlist.fm/setlist/radiohead/2025/royal-arena-copenhagen-denmark-34cc517.html",
              },
            },
          ],
        },
      ],
    };
  },
};
```

### Plugin home pages

When `"pages": { "home": { "title": "...", "page": "home", "description": "..." } }` is declared:

- Listeners see a link to `/plugins/<id>/<home.page>` in **Library** and can pin a shortcut into the sidebar and mobile navigation from the page header or **Settings > My plugins**.
- Listeners can hide individual placements (home, artist/album/playlist/discover sections, or search) per user without affecting other listeners. Admins stay authoritative via capability toggles.

## Contextual sections

Declare `"sections": ["artist", "album", "playlist", "discover"]` (any subset) and export matching handlers under `sections`:

- `sections.artist({ user, userSettings, userApi, artist })` — `artist` has `id` (nullable when viewing a catalog artist not yet in Library), `name`, `mbid`, and `albums`.
- `sections.album({ user, userSettings, userApi, album })` — `album` has `id` (nullable for catalog-only albums), `title`, `artist`, `mbid`, `releaseGroupMbid`, `year`, and `tracks`.
- `sections.playlist({ user, userSettings, userApi, playlist })` — `playlist` as in playlist actions.
- `sections.discover({ user, userSettings, userApi })` — no extra target.

Return `{ sections: [...] }` (up to 4 sections using the same `PluginSection` schema) or `null` / `{ sections: [] }` when you have nothing relevant for that item. Timeout is 5 seconds. Contextual sections load independently after native page content and fail silently so a broken plugin never blocks an artist, album, playlist, or Discover page.

> **Privacy note:** Enabling contextual sections or search sends browsing queries (such as artist names or search text) to the plugin automatically. Declare external services in `uses` and keep each capability independent.

## Search

Declare `"search": true` (or `{ "label": "Setlists", "kinds": ["page", "playlist"] }`) and export `search({ user, userSettings, userApi, query })`.

Return up to 5 results matching `PluginSearchItem` within **2.5 seconds**:

| `type`     | Fields                                                                                                                            | What happens in Aurral                                                                                                                              |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `page`     | `id`, `title`, `page`, optional `detail`, `artworkUrl`                                                                            | Opens `/plugins/<pluginId>/<page>`.                                                                                                                 |
| `track`    | `id`, `title`, `artist`, optional `album`, `durationMs`, `mbid`, `artistMbid`, `albumMbid`, `trackId`, `artworkUrl`, `previewUrl` | Plays if owned (`trackId`). Otherwise previews and can be added to the Library.                                                                     |
| `artist`   | `id`, `name`, optional `mbid`, `artistId`, `detail`, `artworkUrl`                                                                 | Deduplicated against native results by ID/MBID; opens native Artist view.                                                                           |
| `album`    | `id`, `title`, `artist`, optional `releaseGroupMbid`, `albumId`, `year`, `detail`, `artworkUrl`                                   | Deduplicated against native results by ID/MBID; opens native Album view.                                                                            |
| `playlist` | `id`, `name`, `url`, optional `detail`, `trackCount`, `artworkUrl`                                                                | Opens the native playlist preview modal via this plugin's `importList` (`url` must match a declared HTTPS host). Browsing never downloads anything. |

Aurral finds a preview from a song's artist and title. Set `previewUrl` only to play a specific recording instead, such as a live version.

Aurral shows each song once, preferring Library and catalog results over plugin results. It matches by Library track ID or recording MBID. When either result lacks a recording MBID, it compares artist, title and duration rounded to the nearest second. Supply `mbid` for distinct recordings of the same song. **Add to Library** passes the album, duration and MusicBrainz IDs you supply to the download request.

Every search result automatically carries plugin provenance (`sourceLabel`). Stale searches are cancelled when the listener keeps typing; cancellation does not count as a failure.

## Listener API access

Set `"userAccess": true` to act on Aurral's API **as the signed-in listener** instead of the system admin.

When `userAccess` is on, listener-initiated calls receive `userApi: { url, key, scope }`. Pass `userApi.key` in the `X-Api-Key` header:

```js
export default {
  async page({ user, userApi, page }) {
    const res = await fetch(`${userApi.url}/play-events?limit=50`, {
      headers: { "X-Api-Key": userApi.key },
    });
    if (!res.ok) throw new Error(`History read failed (${res.status})`);
    const { events } = await res.json();
    return {
      header: { title: `${user.username}'s recent listens` },
      sections: [
        {
          type: "text",
          items: [{ label: "Recent plays", value: String(events.length) }],
        },
      ],
    };
  },
  actions: {
    async saveMix({ userApi }) {
      const res = await fetch(`${userApi.url}/playlists/static-playlists`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Api-Key": userApi.key,
        },
        body: JSON.stringify({ name: "My Mix" }),
      });
      if (!res.ok) throw new Error(`Could not create playlist (${res.status})`);
      const { playlistId } = await res.json();
      return {
        message: "Created My Mix",
        destination: { type: "playlist", playlistId },
        refresh: "playlists",
      };
    },
  },
};
```

To queue recent listens, read `GET /api/play-events` with the listener credential. A recording reference in `event.trackId` is a song ID. In a foreground action, pass it as `{ "refs": [{ "songId": "song:recording:<mbid>" }] }` to `POST /api/play-queue/resolve` and use the returned `libraryTrackId` numbers in `playback.trackIds`. Skip unresolved entries. Page calls are read-only, so do the POST when the listener clicks.

Security guarantees for `userApi`:

- **Short-lived & invocation-bound**: Minted for that single call and revoked immediately when the call returns, throws, or times out (or if the user is deactivated/deleted, the plugin is disabled, or safe mode is enabled).
- **Least-privilege scope**:
  - `actions.*` and `radio` get `scope: "act"` (full listener read/write according to that user's permissions).
  - Passive reads (`page`, `sections.*`, `search`, `albumGroups`) get `scope: "read"` (**GET and HEAD only**; write methods return `403`).
  - Background jobs (`scheduled`, `events`, `downloadSource`, `importList`, `test`, and MCP `test_plugin`) **never** receive `userApi`.
- **No admin or account-credential escalation**: Even when the active listener is an admin, `userApi` is downgraded to non-admin (`role: "user"`, `accessSettings: false`) and blocked from `/api/users/me/api-key`, `/api/auth/sessions`, password/identity routes, and `/api/plugins/*/personal-settings`.

## Aurral's API

Set `"apiAccess": true` to call Aurral's API as an admin (needed for background `scheduled` tasks, `events`, or admin-wide operations). Every input then has `api: { url, key }`. Send the key in the `X-Api-Key` header.

The key acts as an admin, works only while the plugin is enabled or under `test_plugin`, and stops working in safe mode. The [endpoint reference](https://docs.aurral.org/api/endpoints/) lists every route. The [app API contract](https://docs.aurral.org/api/app-contract/) lists the routes that stay stable between releases.

## Events

List events in the manifest and export a function for each under `events`. Standard events are queued asynchronously (10-second timeout, no retry, answer ignored, crashes/timeouts count toward breaking):

| Event               | When                                                     | Receives                                                                                                                                                                                                |
| ------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `playlist.created`  | A playlist or flow was created                           | `playlist` (`id`, `name`, `kind`, `ownerUserId`)                                                                                                                                                        |
| `playlist.changed`  | A playlist or flow's M3U file changed                    | `playlist` as in actions, plus `title`                                                                                                                                                                  |
| `playlist.removed`  | A playlist or flow's M3U file was removed                | `playlist.title`                                                                                                                                                                                        |
| `album.added`       | A new album was added to the Library                     | `album` (`id`, `title`, `artist`, `mbid`, `releaseGroupMbid`, `year`)                                                                                                                                   |
| `album.removed`     | An album was deleted from the Library                    | `album` (`id`, `title`, `artist`, `mbid`, `releaseGroupMbid`)                                                                                                                                           |
| `track.played`      | Someone played a track                                   | `user`, `track`, `playedAt` (ms), `source`                                                                                                                                                              |
| `download.queued`   | A download job was queued                                | `jobId`, `track` (`title`, `artist`, `album`, `mbid`)                                                                                                                                                   |
| `download.finished` | A download was filed in the Library                      | `track` (`title`, `artist`, `album`, `mbid`, `path`) and `source`                                                                                                                                       |
| `download.failed`   | A download job failed                                    | `jobId`, `error`, `track` (`title`, `artist`, `album`, `mbid`)                                                                                                                                          |
| `playback.changed`  | Live Player Connect state changed (in-memory, coalesced) | `user`, monotonic `revision`, `status` (`playing` / `paused` / `stopped` / `disconnected`), `device`, `track`, `position`, `duration`, `volume`, `muted`, `isShuffleEnabled`, `repeatMode`, `updatedAt` |
| `notification`      | Aurral sent a notification                               | `kind`, `title`, `message`, and notification details                                                                                                                                                    |

Every event also receives `event` (its name).

### Live playback (`playback.changed`)

Unlike stored queue events, `playback.changed` is delivered in memory directly from Player Connect:

- Regular playback progress ticks are suppressed. Updates fire on play, pause, stop, track change, seek, volume/mute/shuffle/repeat change, device handoff, and disconnect (`status: "disconnected"`, `device: null`, `track: null`).
- Updates for a slow subscriber are **coalesced** so intermediate stale states are skipped and the subscriber always receives the latest monotonic `revision`.
- When no active plugin subscribes to `playback.changed`, Aurral does zero extra work.
- Subscribing to `playback.changed` is **read-only** and does not grant permission to control playback.

## Player control

Set `"playerControl": true` (alongside `userAccess` for listener-triggered control) to inspect devices and send commands through Player Connect:

- `GET /api/player/devices` — lists the active listener's connected devices (`id`, `name`, `kind`, `isPlaying`, etc.).
- `GET /api/player/state` — returns the current `PlaybackSnapshot` (`status`, `device`, `track`, `position`, `duration`, `volume`, `muted`, `isShuffleEnabled`, `repeatMode`, `updatedAt`).
- `POST /api/player/commands` — sends a command to the active device (or optional `deviceId`):
  ```json
  {
    "deviceId": "optional-device-id",
    "command": {
      "type": "play_tracks",
      "trackIds": [41, 42, 43],
      "label": "Beethoven Symphony No. 1"
    }
  }
  ```
  Supported `command.type` values: `play`, `pause`, `toggle_play_pause`, `next`, `previous`, `seek` (`{ position }`), `set_volume` (`{ volume }`), `set_muted` (`{ muted }`), `toggle_mute`, `set_shuffle` (`{ enabled }`), `toggle_shuffle`, `toggle_repeat`, `play_tracks` (`{ trackIds, label?, shuffle? }`), `queue_next` (`{ trackIds, label? }`), and `add_to_queue` (`{ trackIds, label? }`).

Plugins without `playerControl` (including read-only `playback.changed` plugins) receive `403 Forbidden` on `POST /api/player/commands`.

## Schedules

Set `"schedule"` (`"15m"`, `"1h"`, `"6h"`, or `"24h"`) and export `scheduled({ settings, libraryFolder, dataFolder, hostFeatures, api })`. Runs within 15 minutes of turning on, 10-minute timeout, answer ignored, never retried. Store cursor state in `dataFolder`.

## Download sources

A download source joins Aurral's other download sources. Admins set its priority (lower first). Aurral checks every downloaded file like any other source; mismatches go to the review queue or are denied.

```js
export default {
  downloadSource: {
    async search({ settings, track }) {
      return [
        {
          id: "123",
          title: "Song",
          artist: "Artist",
          album: "Album",
          durationMs: 215000,
          format: "flac",
          data: { url: "https://example.com/123.flac" },
        },
      ];
    },
    async download({ settings, result, directory }) {
      const response = await fetch(result.data.url);
      const { writeFile } = await import("node:fs/promises");
      await writeFile(`${directory}/123.flac`, Buffer.from(await response.arrayBuffer()));
      return { path: "123.flac" };
    },
  },
};
```

- `search({ track, upgrade, input? })`: return up to 50 `TrackResult` objects (1-minute timeout). Put download metadata in `data`.
- `download({ result, directory })`: write one audio file inside `directory` and return `{ path }` (30-minute timeout), or return `{ pending: "<id>" }` for asynchronous clients.
- **Manual Search input**: set `downloadSource.input: { label, placeholder? }` to collect optional text in Manual Search (`input` is omitted during automatic searches).
- **Albums**: set `downloadSource.albums: true` and export `searchAlbum` and `downloadAlbum`. Add `"tracks": false` for album-only sources.
- **Partial albums**: set `"files": true` and export `listFiles({ id })` and `keepFiles({ id, paths })`.
- **Upgrades**: set `"upgrades": true`; `upgrade` is `null` or `{ currentTier }`.
- **Long downloads**: export `status({ id, directory })` (polled after 3, 6 and 12s, then every 15s, up to 24h; an error in the first three polls is retried) and `discard({ id })`.
- **Review**: add `review: { reason, details? }` beside `path` in the answer from `download` or `status` when a person should judge a track. `details` is up to 10 `{ label, value }` pairs of plain text. The track still has to pass Aurral's own checks. Aurral tries its other results and sources first and shows the file in **Activity > Review** if none of them delivers. Flows have no review, so they skip the file. Albums ignore `review`. To require it, add `downloadReview` to `requires`.
- **Self-filing clients**: return `{ done: true, filed: <count> }` from `status` when files land directly in a read-only Library folder, and set `"keeps": true` when the client monitors every requested album.

## Import lists

```json
{ "importList": { "label": "Bandcamp", "hosts": ["bandcamp.com"] } }
```

The plugin appears in **Import playlist** and can back `playlistPreview` destinations and `playlist` search results. Export `importList.fetch({ url })` returning `{ name, artworkUrl?, canonicalUrl?, tracks }` (up to 5,000 tracks, 2-minute timeout). Set `"sync": false` when links represent immutable snapshots.

## Song radio

Set `"radio": true` and export `radio({ user, userSettings, userApi, seed, count })` (`seed.trackId` is a Library track ID, and `seed.trackIds` holds every seed). Return `{ trackIds }` in play order (up to 500) or `null`. Aurral enforces a 2.5-second live budget (10s failure threshold) and falls back to built-in radio when fewer than half of `count` playable tracks remain. Seed tracks are dropped from the answer.

By default a plugin is asked only about radio from one song. Set `"radio": { "multiTrackSeed": true }` to also be asked about albums, playlists, flows and Autoplay. `seed.trackIds` then holds up to 500 Library track IDs. A longer playlist sends a random 500, chosen again each time the station needs more songs. Aurral 3.5.2 and earlier reject a manifest with this setting.

## Install and update

People install plugins in **Settings > Plugins** from a GitHub repo URL, a `.zip` URL, or a folder in `<dataDir>/plugins/<id>`. Aurral inspects capabilities before install and highlights newly added capabilities on both single and bulk updates.

## Trust and safe mode

Plugins run as trusted Node processes under the Aurral server user. Capability toggles control what Aurral passes to a plugin and which endpoints accept its tokens, but cannot sandbox local Node code. Turning on **Safe mode** (or `AURRAL_SAFE_MODE=true`) disables every plugin, revokes all active plugin tokens immediately, and preserves each plugin's configuration.
