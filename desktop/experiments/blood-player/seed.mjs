// Opt-in, process-local Eden fixture. The normal Eden seed stays unchanged.
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const generator = pathToFileURL("eden/library/generate.ts").href;
registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (url !== generator) return result;
    let source = String(result.source);
    for (const [from, to] of [
      ["LIBRARY_ARTIST_EVERY = 3", "LIBRARY_ARTIST_EVERY = 1"],
      ["ALBUMS_PER_ARTIST = 3", "ALBUMS_PER_ARTIST = 9"],
      [
        "return plan.filter((tracks) => tracks.length > 0);",
        `
        let remaining = 10000;
        const albums = plan.map(tracks => {
          const selected = tracks.slice(0, remaining);
          remaining -= selected.length;
          return selected;
        });
        if (remaining) throw Error("Eden catalogue too small for benchmark");
        return albums.filter(tracks => tracks.length);
      `,
      ],
    ]) {
      if (!source.includes(from))
        throw Error("Update the Blood benchmark fixture for this Eden revision");
      source = source.replace(from, to);
    }
    return { ...result, source };
  },
});
