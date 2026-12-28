# Performance benchmarks

Use a saved run to pick an expensive operation, make one change, then rerun the same workload. All scenarios use disposable SQLite databases, generated files and local service fixtures. They never need an existing Aurral install. Install FFmpeg and the workspace dependencies first.

## Find a starting point

```sh
mkdir -p .scratch
pnpm run perf --help
pnpm run perf list
pnpm run perf profile --out .scratch/server.json
pnpm run perf summary .scratch/server.json
```

The profile ranks server workloads by warm time and lists the largest SQL and payload costs. `summary` reads a saved run without starting Aurral. `run` produces the same measurements as JSON on stdout, or writes them to `--out`. Without a frontend build the server profile omits asset sizes.

For a targeted change, keep the same case, fixture size, build and sample count on both sides. `--only` matches a case-insensitive part of a name. `--statements` prints the five most expensive SQL statements for the first sample and the warm samples to stderr, with total time, executions, rows and query plans. It excludes bound values and stays out of PR artifacts.

```sh
pnpm run perf profile --only "getPlayQueue" --statements --out .scratch/before.json
# Make the change and repeat.
pnpm run perf profile --only "getPlayQueue" --statements --out .scratch/after.json
pnpm run perf diff .scratch/before.json .scratch/after.json
```

For example, look for per-song work in `getPlayQueue` or per-album work in `album download status batch`. For large responses, compare `completed playlist jobs` with `activity recent and completed jobs` and inspect `bytes` and `JS allocated`. Compare `library track search and sort` across both query widths. An expensive SQL plan can return the same number of rows as a cheap one. For scaling, repeat a filtered profile with `--artists 120` and `--artists 600` and inspect both summaries. `diff` rejects different Library sizes or sample counts.

## What runs

| Area                    | Workload examples                                                                                                                                                                         |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Library and search      | First and last pages, filters, favorite badges, batch lookups, broad and narrow full-text searches sorted by plays, search and genre index rebuilds                                       |
| Discovery and listening | Catalog results, editions, charts, editorial pages, radio, Bridge, play history, year-end listening statistics and profiles                                                               |
| Playback and files      | Queue restore, paging, shuffle, queue persistence, play recording, range starts and seeks, album ZIPs and batches of covers                                                               |
| Playlists and activity  | Static and smart playlists, recommendations, Flow templates, status delivery to 12 simulated tabs, deep pagination and listing 7,080 completed jobs                                       |
| Downloads and workers   | Full and scoped status for 20,000 active jobs, 50,000 completed non-ASCII jobs, request creation, job deduplication and settlement, 120 unchanged files, an added album and FLAC analysis |
| Clients and settings    | Subsonic browse, search, sync, playback, scrobbling and editing, local sign-in, settings, plugin entry points and player state                                                            |
| Built frontend          | Initial and route-specific JS and CSS, all chunks, desktop and mobile navigation, scrolling a virtualized track list, pressing Play until audio starts                                    |
| Process                 | Production server startup time and Linux resident memory at readiness                                                                                                                     |

The offline suite leaves queue workers stopped and measures individual operations directly. For end-to-end downloads, [Eden](../../docs/src/content/docs/development/eden.mdx) separates provider time from Aurral overhead, first playable audio, throughput, SQL, CPU and peak memory.

Run `pnpm eden status` first. The download benchmark resets the lab before each scenario. In a checkout without an existing lab, run `pnpm eden up --with slskd`, then `pnpm bench:downloads --runs 3 --out .scratch/downloads.json`. Add `--only track,album` for a shorter run or `--statements` to inspect SQL. Use `pnpm eden down` to remove the lab you created.

## Read a result

- The default run has 600 artists, 4,195 albums and 50,336 tracks. The committed budgets use 120 artists and 10,044 tracks. The minimum of 62 artists leaves room for disjoint playlist edits. Each server workload runs once, then repeats five times. Use `--samples 1` through `--samples 15` to change the number of repeats. Large server or browser runs split between cases across fresh apps to stay within the normal request limit.
- **First** is the first execution of that case in the current process. Earlier cases can warm shared caches. Compare filtered runs with filtered runs. Reads precede mutations. Randomized workloads replay a JavaScript seed per case and iteration. SQLite may still select different rows. Temporary fixtures, including large job sets, stay in place for all samples of a case.
- **Warm p25, p50 and p95** summarize the repeats in milliseconds. With five samples p95 is the slowest observation. Treat it as a clue for a longer run. Other columns report medians. Raw elapsed samples and first-sample counters are in the JSON.
- **CPU** is process user and system time, including the in-process HTTP client. It can exceed elapsed time. **SQL** times SQLite statement execution and cursor reads on the instrumented connection. It excludes statement preparation and the diagnostic query plans. **JS allocated** measures the increase in V8’s cumulative allocation counter during a sample. This includes short-lived objects, the test client and instrumentation. It excludes external buffers, native memory and worker isolates.
- **Queries** counts prepared statement executions. **Rows** counts results delivered to JavaScript, including just the portion of a cursor consumed. **Changes** uses SQLite's total change counter, including triggers. **Sorts** counts temporary B-tree operations in query plans. **Scans** counts unindexed scans of tables from the fixture schema, including aliases. Plans use the first bindings per SQL text and are inspected after timing. The plan and returned row count do not tell you how many rows SQLite examined internally.
- **Bytes** measures decoded response bodies or WebSocket payloads, with temporary directory names normalized in JSON. Binary responses use their actual length. **Calls** counts local provider stand-ins and blocked hosts. Warm catalog reads should issue zero metadata calls.
- **Browser** samples each use a fresh Chromium context with service workers and external requests blocked. A navigation waits for the expected Library content inside the main view and two animation frames. Interaction times start at the click or scroll. FCP is Chromium's first contentful paint. Blocking is the sum of time beyond 50 ms for each long main-thread task completed within the interval. Script, style and layout times come from Chromium. Heap and element counts are snapshots. Resource counts and encoded bytes cover responses completed during the measured interval. Mobile uses an emulated touch viewport.
- **Assets** sum level-9 gzip sizes. Each route includes its served HTML and each linked local script, preload and stylesheet once. The all-chunks measurement counts every built JS and CSS file once, including code loaded lazily.

## Compare builds

```sh
pnpm run build
pnpm exec playwright install --only-shell chromium
pnpm run perf profile --browser --out .scratch/full.json
pnpm run perf profile --browser --only "play to first audio"
```

Build the base checkout too, then run `pnpm run perf compare ../base --browser --json .scratch/comparison.json`. Install Chromium in both checkouts if they pin different Playwright versions. The Perf workflow does this on Linux. The comparison reverses checkout order between rounds, uses two rounds per side by default and accepts `--rounds 1` through `--rounds 10`. To render its artifact again, run `node scripts/perf-report.mts .scratch/comparison.json`.

- The PR report uses the lower quartile across all samples per side. A timing lead needs at least two rounds and a change of at least 20% and 5 ms in the same direction in every paired round. Shared runners are noisy, so time alone never fails the comparison. When comparing with an older runner that interleaved workloads, the report shows both timings and marks the change in method.
- Compressed assets fail on growth above both 5% and 5 KiB. Startup memory fails above both 10% and 10 MiB. Every paired round must agree on the direction. New and removed measurements are visible. Missing rounds, mismatched units and missing required budgets fail the comparison.
- The separate unit test checks [baseline.json](baseline.json) in both directions. Queries, returned rows, writes, temporary B-trees, full scans and bytes can drift up to 5%. Only returned rows and bytes for randomized results get 25%. Scan targets and per-host calls must match exactly. Integer tolerances round down, so small budgets catch even one extra operation.

## Extend coverage

Add an HTTP case to [scenarios.ts](scenarios.ts) or prepare a background operation in [workloads.ts](workloads.ts). Set up representative data outside the timer. Exercise real services against the isolated database, check the response or side effect, and give mutations fresh inputs on every iteration. Add a [browser journey](browser.ts) for costly client behavior and check for meaningful content. Keep names unique and use letters, digits, spaces, commas, periods, underscores or hyphens.

Run `pnpm exec vp test run --project unit .tests/perf/` and inspect any drift. For an intended change, run `pnpm run perf:baseline`, review the resulting diff, rerun the test, and commit the baseline with the reason in the PR. Leave the `perf-accepted` label to maintainers.
