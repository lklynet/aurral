import type { IAudioMetadata, IOptions, IPicture } from "music-metadata";

let ready: Promise<typeof import("music-metadata")> | undefined;
const load = () => (ready ??= import("music-metadata"));

// A broken tag at the end of a file, such as an APEv2 header with no items
// before the ID3v1 trailer (#2425), makes music-metadata throw although the
// audio and its leading tags are fine. Read those instead.
export async function parseFile(filePath: string, options?: IOptions): Promise<IAudioMetadata> {
  const { parseFile: parse } = await load();
  try {
    return await parse(filePath, options);
  } catch (error) {
    if (options?.skipPostHeaders) throw error;
    return parse(filePath, { ...options, skipPostHeaders: true }).catch(() => {
      throw error;
    });
  }
}

export async function selectCover(pictures?: IPicture[]): Promise<IPicture | null> {
  return (await load()).selectCover(pictures);
}
