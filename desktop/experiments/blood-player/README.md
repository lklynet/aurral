# Aurral in Blood

This experimental frontend runs on macOS and in a browser against the existing Aurral API. Use only disposable Eden. The installed desktop and web apps never load this directory.

## What runs on both targets

Shared Blood modules define state, navigation, views, player controls and actions. The Mac build compiles them directly. The web build compiles the same files to WebAssembly. Both call the same API adapter in `web/api.js`. The Mac runs it in JavaScriptCore, uses AppKit and Metal for the UI, and plays through AVPlayer. The web host uses the Blood UI runtime with WebGPU or Canvas 2D, draws covers and symbols on another canvas, and plays through HTML audio. The web build renders the existing icon set to SVG at build time.

- Browse the Library overview, albums, artists, tracks and genres. Open a record by release group, search, sort, change layout, append the next page on scroll, and manage favorites. The mixed Favorites feed preserves server order.
- Discover shows artist recommendations, genre filters, Library badges, song radio and recently added records. The Library and Discover screens use Aurral's fonts, symbols, art and color conversion. Blood controls and layout run on both targets. The build uses React to export icon assets only.
- Play albums and songs now or next, add them to the queue, shuffle, seek, change volume, and repeat a track or queue. The compact player opens a full-screen view with inline timed lyrics, Friends and a save-to-playlist action. Desktop supports Shift ranges, Command or Control selection, and a right-click menu.
- At desktop widths of at least 1024 px, open the side panel to see Now, Queue, Lyrics or Friends while browsing the Library. Play or drag upcoming tracks, clear them, save a playlist, seek from timed lyrics, or open a local listener. The desktop fullscreen player has Minimal, Tabbed and Split layouts. The Chill animation samples the Aurral field equations in Blood at 320 × 200 and scales the result on Metal and Canvas. It respects reduced motion.
- The playing queue owns its page cursor and filters. Near the end, ordered playback requests another page and shuffled playback asks the server for another batch with recent track IDs excluded. Replacing or clearing the queue invalidates outstanding requests. The active page can change independently.
- Browse discovery, releases, trending, charts, shows and curated playlists. Search the catalog and open artists, labels and releases. Coverage depends on the metadata returned by Eden.
- Browse and sort playlist covers, search within a playlist, add Library songs or owned recommendations, remove a Library song, undo a removal for eight seconds without changing playlist order, and drag to reorder a fully loaded, unfiltered playlist on desktop. Start a flow from a template or create a simple weekly flow with one source. Flow creation leaves automatic downloading off. View lyrics and history. Radio and song bridge use the server's existing analysis. Eden can return an empty bridge when there are too few eligible tracks.
- See simplified People, Friends, Activity, Wrapped, account, sessions, plugin, worker and task views. Block or unblock a genre.
- The browser handles password sign-in, sign-out, touch scrolling, direct links and browser history. The native launcher signs into Eden before opening. Each client restores its own queue, cursor, playback position, volume and repeat mode, paused, between launches or tab reloads. A progress checkpoint is saved every ten seconds and on pause and seek. The browser uses session storage for the current tab. The native runner uses a local file. The queue transfer buffer is 4 MiB. Saved playlists are shared through the server.

## Gaps

This is a partial frontend port. The screenshots still differ. The largest remaining gaps include the following.

- Text measurement and clipping, hover and selection, portrait cropping, menu positions, background gradients and motion differ. The desktop panel has a fixed width of 352 px. Library and Discover use two linear fades to approximate the original radial gradient. Desktop fullscreen lacks device switching, idle hiding, Beat, MilkDrop and Orbit. The share icon copies track details. Mobile does not yet have all desktop gestures or playlist editing controls. Pending removals show one Undo action at a time, newest first. Closing or reloading the client before the timer expires cancels pending removals.
- Discover and album detail omit sections and actions. Album menu actions use up to 100 tracks. Radio, shuffle and repeat lack some transitions. Gapless playback, remote playback control and OS media controls are missing. The clients keep independent playback state.
- Account linking, onboarding, SSO, share import, download management, collaborative playlist controls, advanced flow rules, most settings and admin actions, full social interactions and plugin-provided pages still need the shipping app. Some lists show summaries only. There is no production server switcher, installer or automatic update flow.
- Testing covers macOS and headless Chromium with Canvas 2D. WebGPU, other desktop operating systems, audio quality and screen reader behavior remain unverified.

The web build adapts the frame exports and host hooks from Blood v0.0.20 in a temporary directory. Recheck those hooks when upgrading the SDK. The browser host draws the image and symbol layers separately. Its extra canvas and the separate host adapters count toward implementation cost. There is no feature-equivalent line-count comparison yet.

## Tracks benchmark

These figures predate the docked panel, continuous queue, playlist editing and fullscreen visualizer. They describe the earlier Tracks checkpoint. A separate Mac block hit Eden’s account request limit and was discarded. The final SSH connection ended after 12 launches. We restarted the same proxy and ran the remaining Electron and Blood pair in the planned order.

| Median across six runs                  |    Blood | Existing client |
| --------------------------------------- | -------: | --------------: |
| Mac launch to first Tracks rows         |   154 ms |        376.5 ms |
| Mac physical footprint                  |   87 MiB |       341.5 MiB |
| Mac median scroll interval              | 10.01 ms |        10.00 ms |
| Mac 95th percentile scroll interval     | 15.31 ms |        13.35 ms |
| Browser navigation to first Tracks rows | 184.5 ms |          291 ms |

The Mac runner reported 87 MiB for Blood in every measured run, rounded to whole MiB. Electron ranged from 317 to 412 MiB. Scroll pacing was less consistent in Blood. Browser timings varied with machine load. Earlier browser blocks measured 164 and 252.5 ms for Blood and 273 and 559.5 ms for React. No browser memory measurement was made.

Aurral `6f25facd7` with this experiment, Blood 0.0.20, a seeded Eden library of 10,000 FLAC files on 894 albums and 9,981 distinct tracks. Both tests excluded sign-in. Each median uses six runs after one warm-up per client, with three blocks of Blood, existing client, existing client, Blood. These are timings for opening Tracks with a warm server. The production clients initialize features this experiment lacks.

On the Mac mini M4 at 100 Hz the test used 1280 × 820 windows and fresh processes. The native build runs in release mode. Electron 45.8.2 loads Aurral's production React build in an isolated BrowserWindow, excluding the packaged desktop shell and connection flow. Both clients use the same loopback proxy to Eden over SSH. Blood reports the first render submission with tracks. Electron reports the first animation callback after row controls appear. The runner samples summed macOS physical footprint for the process tree 1.5 seconds later and verifies 3,600 pixels of scroll and muted playback. Scroll intervals measure callback pacing over 120 steps of 30 pixels. They do not measure displayed frames.

The browser test uses Playwright Chromium on Linux, GPU disabled, a fresh context per page, local loopback HTTP, a 1280 × 820 viewport and the production React build. It times navigation to the first animation callback after two track play controls appear in the DOM. Blood exposes those controls through the accessibility layer. Neither test measures when pixels reach a screen. Browser and Mac timings have different start points and should only be compared within each pair.

## Reproduce

Use a fresh disposable checkout for the scaled seed. Run `pnpm eden status` first. Reuse a running lab when available. The optional loader changes the plan in memory during initial seeding only. It does not resize an existing lab.

```sh
pnpm --filter aurral-frontend run build
setsid node --import ./desktop/experiments/blood-player/seed.mjs eden/cli.ts dev
```

### Browser

On Linux, install workspace dependencies and use the Blood v0.0.20 compiler, matching source checkout, GNU sed, rsync, Clang and wasm-ld. Run from the Aurral root with Eden running. Use only the loopback lab's port. Save the proxy PID to stop it later.

```sh
app="$PWD/desktop/experiments/blood-player"
export BLOOD_SOURCE=/path/to/blood-v0.0.20
export BLOOD_WASM_LD="$(command -v wasm-ld)"
bash "$app/web/build.sh"
export EDEN_API="$(node -p 'require("./.eden/ports.json").aurralApi')" EDEN_PORT=47220
(cd .scratch/blood-web && exec setsid node "$app/serve.mjs") &
blood_proxy=$!
node --test "$app/web/api.test.mjs"
node "$app/web/test.mjs"
```

Open [the web client](http://127.0.0.1:47220/library/tracks) and sign in with the disposable Eden account from `pnpm eden status`. The Playwright test uses that lab's test admin. It saves a playlist called Blood-Shared containing Airbag if absent, checks selection, fullscreen controls, playback across the first 100 tracks, reload, history and a narrow touch viewport. A separate edit test creates its own temporary playlist, adds tracks, reorders, checks that undo sends no writes, lets a second removal expire, verifies the membership change, then deletes just that test playlist with file deletion disabled. For the browser comparison, serve the built React client from a second port and run the same harness with `REACT_PORT` set.

```sh
(cd frontend && EDEN_PORT=47221 exec setsid node "$app/serve.mjs") &
react_proxy=$!
REACT_PORT=47221 node "$app/web/test.mjs" > .scratch/blood-web/browser.ndjson
REACT_PORT=47221 node "$app/web/compare.mjs" > .scratch/blood-web/pixels.ndjson
kill "$react_proxy"
kill "$blood_proxy"
```

The comparison writes 22 PNG pairs in `.scratch/blood-comparison/` for 1280 × 820 and 390 × 820 Chromium. It covers eight browsing screens at both widths, all four desktop panel tabs, desktop fullscreen and mobile Now playing. It counts pixels with any RGB difference and separately reports the number where the largest channel difference exceeds 16 out of 255. This is a diagnostic. Font rasterization, playback timing, restored sessions and data changes can affect the count. A nonzero count means the screenshots differ. The desktop screenshot runner below also captures six native screens for inspection. The panel scenario opens all four tabs during playback and then captures the fullscreen player.

### Native macOS

Generate the assets from the Aurral root on a machine with Node 26, uv, the frontend dependencies and Playwright Chromium. Copy the resulting `assets/` directory into the Mac work directory beside the player.

```sh
app="$PWD/desktop/experiments/blood-player"
work="$PWD/.scratch/blood-assets"
uv venv "$work/venv"
uv pip install --python "$work/venv/bin/python" fonttools brotli
"$work/venv/bin/python" "$app/fonts.py" "$work/assets"
node "$app/colors.mjs" "$work/assets/colors.js"
node "$app/web/icons.mjs" "$work/icons.mjs"
node "$app/sprites.mjs" "$work/icons.mjs" "$work/assets"
```

On a Mac with Xcode, Node 26 and the Blood 0.0.20 compiler, use an empty work directory. Copy the contents of this experiment into it and the built frontend directory as `dist`. Extract the arm64 Electron 45.8.2 archive under `electron/`. Use a disposable checkout of Blood so the app can import the matching UI sources.

```sh
git clone --depth 1 --branch v0.0.20 https://github.com/anomalyco/blood blood
mkdir blood/apps/aurral
cp *.blood *.m blood/apps/aurral/
cp web/api.js ./api.js
(cd blood && blood test aurral && blood build aurral.main --release -o ../player)
clang -Wall -o footprint footprint.c
```

Set `EDEN_API` to the local Eden API port from the lab's ports file, or its loopback SSH forward. Choose a free loopback port for `EDEN_PORT`. The example uses Node's detached spawn to start the proxy in its own session on macOS. Keep the PID it prints.

```sh
export EDEN_API=47140 EDEN_PORT=47141
node -e 'const p=require("node:child_process").spawn(process.execPath,["serve.mjs"],{detached:true,stdio:["ignore",1,2]});console.log(p.pid);p.unref()'
node run.mjs blood electron
node run.mjs blood electron electron blood blood electron electron blood blood electron electron blood > results.ndjson
EDEN_COMPACT=1 node run.mjs blood
node run.mjs screens
node run.mjs panel
# Archive the captures before overwriting them at the compact size.
EDEN_COMPACT=1 node run.mjs screens
# After the browser test on this same Eden lab
node run.mjs playlist
node run.mjs open
```

Keep the adapter `api.js` beside the executable. The interactive runner saves a local `eden-queue.txt` in this disposable work directory. The last command opens the interactive native app with sound enabled. Search for Airbag for a generated tone. Most Eden FLACs contain silence. For native use alone, point `EDEN_PORT` directly to the loopback Eden API and skip the proxy, frontend and Electron setup. The harness writes captures and results in the work directory. Stop only the proxy PID you started and the Eden dev PID recorded by the lab if you launched it.
