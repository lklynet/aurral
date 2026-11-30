import type { IAudioMetadata, IOptions, IPicture } from "music-metadata";

let ready: Promise<typeof import("music-metadata")> | undefined;
const load = () => (ready ??= import("music-metadata"));

export async function parseFile(filePath: string, options?: IOptions): Promise<IAudioMetadata> {
  return (await load()).parseFile(filePath, options);
}

export async function selectCover(pictures?: IPicture[]): Promise<IPicture | null> {
  return (await load()).selectCover(pictures);
}
