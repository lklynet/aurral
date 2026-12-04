export type ImageSize = { url: string; width: number };

export const RESIZED_IMAGE_WIDTHS = [128, 256, 512] as const;

export const resizedImageWidth = (requested: number) =>
  requested > 0 ? (RESIZED_IMAGE_WIDTHS.find((width) => width >= requested) ?? null) : null;

const FANART = /^(https?:\/\/assets\.fanart\.tv)\/fanart\//i;
const FANART_SQUARE =
  /^https?:\/\/assets\.fanart\.tv\/fanart\/music\/[^/?#]+\/(?:albumcover|artistthumb)\//i;
const DEEZER =
  /^(https?:\/\/[\w-]+\.dzcdn\.net\/images\/[a-z]+\/[0-9a-f]+\/)(\d+)x\d+(-[^/?#]*\.(?:jpg|png))$/i;
const DEEZER_MAX_WIDTH = 1000;
const DEEZER_WIDTHS = [120, 250, 500, DEEZER_MAX_WIDTH];
const APPLE_COVER =
  /^(https:\/\/is\d+(?:-ssl)?\.mzstatic\.com\/image\/thumb\/[^?#]+\/)600x600(bb\.[a-z]+)$/i;
const APPLE_COVER_WIDTHS = [100, 250, 500, 600];
const CAA_COVER =
  /^(https?:\/\/coverartarchive\.org\/release\/[^/?#]+\/[^/?#]+)-(?:250|500|1200)(\.[a-z]+)$/i;
const LIDARR_COVER =
  /^(https?:\/\/imagecache\.lidarr\.audio\/v1\/caa\/[^/?#]+\/[^/?#]+)-(?:250|500|1200)(\.[a-z]+)$/i;
const COVER_ARCHIVE_WIDTHS = [250, 500, 1200];
const ARTIST_PHOTO = /^https?:\/\/r2\.theaudiodb\.com\/images\/media\/artist\/thumb\/[^/?#]+$/i;
const WIKIMEDIA_COMMONS =
  /^(https:\/\/upload\.wikimedia\.org\/wikipedia\/commons)\/([0-9a-f]\/[0-9a-f]{2}\/([^/?#]+\.(?:jpe?g|png)))$/i;
const WIKIMEDIA_WIDTHS = [250, 500, 960];
const AURRAL_COVER =
  /\/api\/(?:playlists\/(?:artwork\/[^/?#]+|flow-templates\/[^/?#]+\/cover)|discover\/playlists\/[^/?#]+\/[^/?#]+\/cover)(?:\?|$)/;
const AURRAL_COVER_WIDTH = 1000;
const LIBRARY_COVER =
  /\/api\/(?:library\/(?:(?:albums|artists)\/[^/?#]+\/cover|artwork\/[^/?#]+\/[^/?#]+)|playlists\/track-artwork\/[^/?#]+)(?:\?|$)/;
export const LIBRARY_COVER_WIDTH = 512;

const sizedAurralCover = (url: string, fullWidth: number): ImageSize[] => [
  ...RESIZED_IMAGE_WIDTHS.filter((width) => width < fullWidth).map((width) => ({
    url: `${url}${url.includes("?") ? "&" : "?"}w=${width}`,
    width,
  })),
  { url, width: fullWidth },
];

export function originalImage(url: string) {
  const deezer = url.match(DEEZER);
  if (deezer && Number(deezer[2]) < DEEZER_MAX_WIDTH) {
    return `${deezer[1]}${DEEZER_MAX_WIDTH}x${DEEZER_MAX_WIDTH}${deezer[3]}`;
  }
  return url.replace(CAA_COVER, "$1$2").replace(LIDARR_COVER, "$1$2");
}

export function imageSizes(url: string): ImageSize[] {
  if (FANART.test(url)) {
    return [
      { url: url.replace(FANART, "$1/preview/"), width: 200 },
      { url: url.replace(FANART, "$1/bigpreview/"), width: 400 },
      ...(FANART_SQUARE.test(url) ? [{ url, width: 1000 }] : []),
    ];
  }
  const deezer = url.match(DEEZER);
  if (deezer) {
    return DEEZER_WIDTHS.map((width) => ({
      url: `${deezer[1]}${width}x${width}${deezer[3]}`,
      width,
    }));
  }
  const apple = url.match(APPLE_COVER);
  if (apple) {
    return APPLE_COVER_WIDTHS.map((width) => ({
      url: `${apple[1]}${width}x${width}${apple[2]}`,
      width,
    }));
  }
  const archiveCover = url.match(CAA_COVER) ?? url.match(LIDARR_COVER);
  if (archiveCover) {
    return COVER_ARCHIVE_WIDTHS.map((width) => ({
      url: `${archiveCover[1]}-${width}${archiveCover[2]}`,
      width,
    }));
  }
  if (ARTIST_PHOTO.test(url)) {
    return [
      { url: `${url}/small`, width: 240 },
      { url: `${url}/medium`, width: 360 },
      { url, width: 700 },
    ];
  }
  const wikimedia = url.match(WIKIMEDIA_COMMONS);
  if (wikimedia) {
    return WIKIMEDIA_WIDTHS.map((width) => ({
      url: `${wikimedia[1]}/thumb/${wikimedia[2]}/${width}px-${wikimedia[3]}`,
      width,
    }));
  }
  if (AURRAL_COVER.test(url)) {
    return sizedAurralCover(url, AURRAL_COVER_WIDTH);
  }
  if (LIBRARY_COVER.test(url)) {
    return sizedAurralCover(url, LIBRARY_COVER_WIDTH);
  }
  return [];
}
