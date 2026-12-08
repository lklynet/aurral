import { isSpotifyExportFile, spotifyExportTally } from "../../../lib/spotifyExport.ts";
import {
  isYouTubeHistory,
  isYouTubeTakeoutFile,
  youtubeTakeoutPlays,
} from "../../../lib/youtubeTakeout.ts";
import { readZipEntries, ZipReadError } from "./zipEntries.ts";

type Source = { name: string; read: () => Promise<string> };
type Parsed = { data: unknown } | { error: unknown } | { skip: true };

const isJson = (name: string) => /\.json$/i.test(name);
const knownExport = (name: string) => isSpotifyExportFile(name) || isYouTubeTakeoutFile(name);

async function collectSources(files: Iterable<File>) {
  const sources: Source[] = [];
  for (const file of files) {
    if (/\.zip$/i.test(file.name)) sources.push(...(await readZipEntries(file, isJson)));
    else if (isJson(file.name)) sources.push({ name: file.name, read: () => file.text() });
  }
  return sources;
}

async function parseSource(source: Source): Promise<Parsed> {
  try {
    return { data: JSON.parse(await source.read()) };
  } catch (error) {
    return knownExport(source.name) ? { error } : { skip: true };
  }
}

function addSource(tally: ReturnType<typeof spotifyExportTally>, source: Source, data: unknown) {
  if (isYouTubeTakeoutFile(source.name) || isYouTubeHistory(data)) {
    const plays = youtubeTakeoutPlays(data);
    // Kids and search histories share the basename but hold no music plays.
    // Registering an empty history would block the real one on that basename.
    // One YouTube history per import, whatever its localized name, matching
    // the English file the tally already deduplicates on.
    if (plays.length > 0) tally.addPlays("watch-history.json", plays);
  } else if (isSpotifyExportFile(source.name)) {
    tally.add(source.name, data);
  }
}

export async function readImportedHistory(files: Iterable<File>, now = Date.now()) {
  const tally = spotifyExportTally(now);
  for (const source of await collectSources(files)) {
    const parsed = await parseSource(source);
    if ("error" in parsed) {
      if (parsed.error instanceof ZipReadError) throw parsed.error;
      throw new Error("Couldn't read that export. Takeout exports need to be JSON.", {
        cause: parsed.error,
      });
    }
    if ("data" in parsed) addSource(tally, source, parsed.data);
  }
  return tally.artists();
}
