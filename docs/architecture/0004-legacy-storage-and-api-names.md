# Legacy storage and API names

Status: Accepted

## Problem

Aurral started with one weekly flow that owned its tracks. Today the Library owns every track. A static playlist is a fixed or synced list of references to Library tracks, and a flow is a playlist that Aurral rebuilds on a schedule from temporary files. Flows and static playlists are the two kinds of playlist.

The code kept the old names long after the model changed. `weeklyFlow` modules ran every download, `sharedPlaylist` meant static playlist, and "canonical library" meant the only library there is. New contributors went looking for systems that no longer exist.

## Decision

Code uses names that match the current model:

- `backend/services/downloadJobs` runs download jobs for the Library, flows, and upgrades.
- `backend/services/flows` builds and schedules flows.
- `backend/services/playlists` stores flows and static playlists and runs playlist operations.
- `backend/routes/playlists` serves `/api/playlists`.
- `frontend/src/pages/playlists` holds the flow and static playlist pages.

Stored data uses the current names too. 3.0 renamed the tables, columns, queues, task kinds, and settings keys on its first start, and 3.5 is the last version with that code.

The JSON API uses the current names too. Version 2 of the [app contract](../src/content/docs/api/app-contract.mdx#changes-from-version-1) dropped the older names that version 1 returned beside them. `library*Id` always means a Library ID.

`LIBRARY_FOLDER` names the Library folder. Aurral no longer reads `DOWNLOAD_FOLDER`, `WEEKLY_FLOW_FOLDER`, or `PLAYLIST_FOLDER`. An install that still set one had its folder copied to Settings by a migration.

Playlist files live in `_playlists` in the Library folder.

These names stay, because something outside Aurral depends on them or renaming them would cost more than it explains:

| Name                         | Where                       | Holds                                                                          |
| ---------------------------- | --------------------------- | ------------------------------------------------------------------------------ |
| `playlistId`, `playlistType` | Job fields                  | The owner, `library` or a flow ID, or `quality-upgrade`                        |
| `canonicalJobId`             | Static playlist track field | The Library job that the track references                                      |
| `canonicalAlbumId`           | Stored activity metadata    | The Library album, read into `libraryAlbumId`                                  |
| `shared`, `shared-song`      | Subsonic IDs                | Static playlists and their songs                                               |
| `downloadFolderPath`         | Settings key                | The Library folder                                                             |
| `aurral_history`             | Table                       | Activity history                                                               |
| `managedBy`                  | Stored activity metadata    | `aurral` on a request Aurral made, which tells it from an older Lidarr request |

Subsonic clients store `shared` and `shared-song` IDs for favorites, offline caches, and playlists, so a rename would make them treat existing items as new ones.

Migration code keeps the old names, such as `weeklyFlows` and `playlist_download_jobs`, because it describes data from older versions.

## Upgrading from Aurral 2

3.6 removed the code that upgrades a database to 3.0. Aurral opens a database only when `PRAGMA user_version` is at least 26, the number of migrations 3.0.0 shipped with (`backend/config/upgrade-gate.ts`). Every stable 3.x database passes. For one from Aurral 2 or an early 3.0 nightly, Aurral exits before it writes anything and asks the admin to start the `3.5` image first. Restoring a backup applies the same check. Don't add any of the removed code back.

The gate needs no other marker. By 3.0.0, the steps that ran outside the list (the job queue move, the Lidarr conversion, and the playlist file move) ran on every start, so a database with 26 migrations has finished them.

An album's owner and monitoring live in `library_management` alone. Older versions also kept them in the album's metadata, and a migration copied what was left there. It leaves the old values in place, so 3.5 can still read the database after a rollback.

A schema or data change is a new function at the end of `migrations` in `backend/config/migrations.ts`. Aurral runs the ones a database hasn't run yet, in order, in one transaction, and records their names in `applied_migrations`. Never edit, rename, reorder, or remove a migration that shipped, and don't add a marker: the name is the marker. Add its name to `.tests/fixtures/migration-names.txt` with `vp test run .tests/migration -u`.

Versions up to 3.5.2 only counted migrations in `PRAGMA user_version`. A database without `applied_migrations` is taken to have run that many from the start of the list. Aurral still raises the count, because the upgrade gate and those versions read it.

A count can't tell two builds apart. A preview and main could each add a different migration 98, and moving from one to the other skipped the second. With names, the missing one runs. A name this build doesn't know means a newer or preview build changed the database. Aurral logs a warning and starts anyway, because many changes only add to the schema, and refusing would leave people who go back from a nightly to stable without a server.

Before it runs migrations on an existing database, Aurral saves a copy to `backups/before-upgrade-<count>.db` and keeps the last two. If the copy fails, for example on a full disk, Aurral logs a warning and upgrades anyway. A failed migration rolls back, so the copy is only for going back to an older version. Migration 1 is the 3.0 schema and every 3.0 data upgrade. It tolerates columns and rows that already exist, because it ran on databases from 2.x and 3.0 nightlies, which started at 0.
