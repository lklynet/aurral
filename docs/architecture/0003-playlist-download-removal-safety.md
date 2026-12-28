# Playlist download removal safety

Status: Accepted

## Problem

A playlist import creates download jobs, queued pipeline jobs, and provider work. Removing the playlist used to clear the Aurral tracker without cancelling the other work. A running pipeline could then finish and move a file into the removed playlist, or leave a file that no tracker row described.

The operation is asynchronous. The delete endpoint can return before the worker has removed the playlist file and its files.

## Decision

Treat playlist removal as a durable cancellation boundary.

- SQLite stores a cancellation state and a generation for each playlist.
- SQLite stores cancellation tombstones for individual jobs.
- For providers whose work can outlive a pipeline payload, SQLite records the operation ID as soon as work is created; the durable provider-work path currently covers slskd searches.
- Playlist-scoped cleanup includes quality-upgrade jobs whose owning playlist ID is stored separately from their queue type.
- Each download job stores the playlist generation that was active when Aurral created it.
- The worker, pipeline payload, and commit handler use the stored generation.
  They never substitute the playlist's current generation.
- The delete path marks the playlist cancelled before it waits for the download locks.
- The delete path cancels matching pipeline jobs and known provider work before it clears tracker rows.
- A pipeline checks the durable state before each phase and before it queues another phase.
- Download locks are keyed by the job's owner, stored as `owner_id`. Library downloads all share the owner `library`; flows use their own ID. Static playlists own no downloads. A pipeline phase holds a shared `download-step:<owner>` lock for the whole phase (while serializing overlapping job IDs in-process so different tracks run concurrently). Importing a file holds an exclusive `download-import:<owner>` lock. Deletion and other ownership changes take exclusive locks on both, acquiring `download-step:<owner>` first (draining active shared step locks while blocking new ones) before `download-import:<owner>`.
- Because a playlist mutation waits for active step locks to finish, a pipeline step still keeps its provider work bounded and checks durable cancellation state before committing.
- A finalizer and playlist deletion share the import lock. A finalizer that gets the lock first completes before deletion removes the file. A finalizer that waits sees the cancellation state and does not import the file.
- Approving a download held for review takes only the import lock. It waits for other imports and ownership changes, but not for another track's search or transfer. It then queues a playlist sync and checks whether the playlist is complete under the step lock. The sync job publishes to media servers later, outside the download locks.
- Linking an indexed Library file to a missing track takes no download lock. It changes one job in one SQLite transaction, after checking the cancellation marks that deletion and cancellation write before they wait for the locks, and the record of cleanup a cancellation or retry keeps for the track until it is done. It never waits behind another track's import. A disk import of the same track marks it in progress while it copies, and a link leaves a marked track alone.
- A flow refresh validates its operation token, flow state, and planned settings under both download locks before it cancels old jobs. Flow settings updates take the same locks. A stale plan therefore leaves the current jobs active, and a settings update cannot race provider cleanup.
- Clearing all jobs snapshots the current rows, cancels those jobs, and removes them under the affected playlist locks. Jobs created after the snapshot stay queued.
- Library-track removal waits for provider cleanup before deleting matching jobs or files.
- Library-track deletion reads each matching job's current `finalPath` after provider cancellation finishes. It includes that path in file cleanup before removing the track, so a finalizer that already held the lock cannot leave an untracked file behind.
- Library-track deletion unlinks a file only when Aurral's Library folder holds it. Files in read-only folders stay in place.
- A flow job whose file is a Library file outside `_flows/` only links that file. It is never the source of an upgrade or a replacement, and an upgrade it already owns finishes without deleting the file. Only the Library's own job replaces a Library file.
- Library-track and album deletion remove the static playlist tracks that referenced the deleted library jobs, under each playlist's download locks. Quick and full library refreshes remove any remaining static playlist track whose referenced job no longer exists, so a failed or older deletion cannot leave a hidden track that still blocks adding the same song.
- slskd submissions, album downloads from every download source, and downloads that a source hands to its client, like deemix's, use the import lock. Each handler records the provider ID before releasing the lock, and cancellation reads the current job metadata after it acquires the lock, so it always sees the ID to clean up.

When a flow is created again with the same ID, Aurral advances the generation. Payloads from the removed flow remain invalid even if their queued jobs survive a restart.

## Static playlists

A static playlist is a list of references to Library downloads. Adding a track creates or reuses a Library job and stores its ID as the track's `canonicalJobId`. Static playlists own no jobs, files, or cancellation generations.

- A Library job remembers the playlist that started its download in `started_by_playlist`. Aurral sets it only when the playlist created a job with no file. Adding the track to another playlist, favoriting it, or requesting it in the Library clears it. The mark never comes back.
- A playlist request may reuse the same recording from another album. The job then describes that file, like any reused Library file, and playlist metadata is not written back to it.
- Removing a track or deleting a playlist commits the membership change first, under the playlist's lock. It then cancels each removed job that is still downloading, when this playlist started it and nothing else wants it: no other static playlist references it and no user starred its song. Cancellation takes the `library` locks, so it runs after the playlist lock is released.
- A track may name a Library file directly, with no job. Deleting that file in Aurral removes the track.
- A file that disappears outside Aurral never removes a track. After a full scan that reached every folder, `settleMissingFiles` marks its Library job failed. A track with no job gets a failed one, so it stays listed as missing. An empty or unreachable folder counts as a drive that is not connected, and nothing is marked. The daily missing-track search retries only what Aurral downloaded. When a scan finds the file again, the job completes.
- Neither path deletes a finished file. The one exception is a synced playlist that does not keep removed tracks. When its source drops a track, Aurral deletes the file if the playlist downloaded it, the same rules leave it unwanted, and no other job uses the path.
- A startup migration (`backend/config/static-playlist-library-migration.ts`) moved jobs that older versions stored under a static playlist ID to `library`, merged duplicates of a file the Library already had, and marked the jobs that the playlist downloaded.

## Provider limits

Aurral cancels provider work when the adapter exposes a verified operation:

- slskd searches recorded durably or found in the pipeline payload are deleted; transfer IDs found in the pipeline payload are also deleted.
- deemix queue items are removed.
- SABnzbd and NZBGet queue and history deletion checks the response status. If the client reports that it removed nothing, Aurral confirms that the item is absent before treating cleanup as complete.
- A source on the download source contract, like yt-dlp, qBittorrent, or a plugin, has its staging folder removed and is told to discard a pending download. A download running in Aurral, like yt-dlp's, stops within a second, and its step removes what it wrote.

A provider that is disabled, unreachable, failing, or no longer knows the download never blocks a cancellation. Aurral logs a warning, leaves that work on the provider, and still removes its own jobs, files, and playlists. A user must always be able to cancel a download and remove what it was for, and a provider Aurral can't reach can't be cleaned up by waiting on it. An slskd search that could not be deleted stays recorded. Aurral tries it again the next time that job is cancelled, and at its next start once the job is gone.

Aurral does not delete a source file merely because a Usenet provider reports its path. A path mapping can point into a shared library. The provider response does not prove that Aurral owns the file. deemix keeps no finished files, so Aurral moves them out of its folder when a download finishes, and copies one that sits in the Library folder or a read-only folder. Cancellation prevents import, while provider-specific cleanup handles work that Aurral can identify.

Subsonic playlist edits follow the static playlist rules above. A song the client removes leaves the playlist and keeps its file, so a client that removes songs and adds them back in a later request can still name them. If flow cleanup cannot be queued, Aurral restores only the cancellation markers created by that request; a failed flow disable also restores its previous enabled state.

Removing a native source's staging folder does not require the source to be configured because it removes local files.

## User-visible behavior

Playlist and flow deletion are queued operations. The UI reports that removal is queued until the background operation completes. Activity can still show work while a provider finishes a request, but that work cannot create a new Aurral playlist file after the cancellation boundary.

Clearing all jobs waits for in-flight playlist imports. Jobs created after the clear starts stay queued.
