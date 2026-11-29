import { isSpotifyExportFile, spotifyExportTally } from "../../../lib/spotifyExport.ts";
import { isYouTubeTakeoutFile, youtubeTakeoutPlays } from "../../../lib/youtubeTakeout.ts";
import { readZipEntries } from "./zipEntries.ts";

export async function readImportedHistory(files: Iterable<File>, now = Date.now()) {
  const include = (name: string) => isSpotifyExportFile(name) || isYouTubeTakeoutFile(name);
  const sources: { name: string; read: () => Promise<string> }[] = [];
  for (const file of files) {
    if (/\.zip$/i.test(file.name)) sources.push(...(await readZipEntries(file, include)));
    else if (include(file.name)) sources.push({ name: file.name, read: () => file.text() });
  }
  const tally = spotifyExportTally(now);
  for (const source of sources) {
    let data: unknown;
    try {
      data = JSON.parse(await source.read());
    } catch {
      throw new Error("Couldn't read the history export. Choose JSON for Google Takeout.");
    }
    if (isYouTubeTakeoutFile(source.name)) tally.addPlays(source.name, youtubeTakeoutPlays(data));
    else tally.add(source.name, data);
  }
  return tally.artists();
}
