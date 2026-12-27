# Song identity

Status: Accepted

## Problem

Aurral asks "is this the same song?" when it scans, imports, tags, downloads, and plays. Each place grew its own rule. One rule decided that "Don't Stop" with a curly apostrophe was already in the Library and played it, while another downloaded it again. The scan merged "Song, Pt. 1" and "Song, Pt. 2" when two files claimed one track number. A fix in one place rarely reached the others.

## Decision

`compareSongs` in `backend/services/trackMatching/songIdentity.ts` answers for songs that share no recording ID. It returns `same`, `different`, or `unsure`.

- **IDs come first.** A shared MusicBrainz recording ID settles the question before a caller compares names. Callers own that step, since they know which IDs can be stale.
- **Spelling is not a difference.** Case, accents, punctuation, "&" for "and", and a remaster label name the same song.
- **Labels need a length.** A guest credit or "Original Mix" on one side is the same song only when both lengths are known and agree. Without them it is `unsure`.
- **Versions, numbers, and guests that conflict are different songs.** So are lengths more than `MAX_DURATION_GAP_MS` apart, and ISRCs that differ.
- **Everything else that looks close is `unsure`**, such as a typo or a note like "(Trinix Version)".
- **`unsure` never tags, reuses, or merges a file by itself.** Only evidence from outside the names can settle it: the same place on one album (`isSameSongAtPlace`), or an ISRC that names the recording.

A feature chooses which answers it accepts. It doesn't compare titles or lengths itself.

## What stays separate

- **Playlist entries.** `buildPlaylistTrackIdentity` and `tracksShareMembership` ask whether two rows are the same entry, not the same song. A playlist may hold two versions of a song, and a sync must not fold them.
- **Download candidates.** `compareRecording` scores what a search offers from file names, folders, and uploaders. It has more evidence and a stricter bar than two titles.
- **Stored keys.** `libraryNameKey` builds identity keys saved in the database, so changing it needs a migration.

## Traps

- The answer isn't transitive. "Song (feat. A)" and "Song (feat. B)" are different, and each can be the same as "Song". Don't group songs by it.
- Add new cases to the table in `.tests/track-matching/song-identity.test.ts`. It runs each pair through every feature, so a rule that only one of them follows fails there.
