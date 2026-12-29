export type ImageSize = { url: string; width: number };

const RESIZED_IMAGE_WIDTHS = [128, 256, 512] as const;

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
const CAA_CDN_ORIGIN = "https://caa.aurral.org/release/";
const CAA_RELEASE =
  /^https?:\/\/(?:coverartarchive\.org\/release|imagecache\.lidarr\.audio\/v1\/caa)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/\d+)(?:-(250|500|1200))?(\.(?:jpg|jpeg|png))(?=[?#]|$)/i;
const CAA_CDN_RELEASE =
  /^https:\/\/caa\.aurral\.org\/release\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/\d+)(?:-(250|500|1200))?(\.(?:jpg|jpeg|png))(?=[?#]|$)/i;
const CAA_COVER =
  /^(https?:\/\/coverartarchive\.org\/release\/[^/?#]+\/[^/?#]+)-(?:250|500|1200)(\.[a-z]+)$/i;
const LIDARR_COVER =
  /^(https?:\/\/imagecache\.lidarr\.audio\/v1\/caa\/[^/?#]+\/[^/?#]+)-(?:250|500|1200)(\.[a-z]+)$/i;
const COVER_ARCHIVE_WIDTHS = [250, 500, 1200];
const TICKETMASTER = /^(https:\/\/s\d+\.ticketm\.net\/dam\/[ae]\/[a-f0-9]{3}\/[a-f0-9-]+_)SOURCE$/i;
const ARTIST_PHOTO = /^https?:\/\/r2\.theaudiodb\.com\/images\/media\/artist\/thumb\/[^/?#]+$/i;
const WIKIMEDIA_COMMONS =
  /^(https:\/\/upload\.wikimedia\.org\/wikipedia\/commons)\/([0-9a-f]\/[0-9a-f]{2}\/([^/?#]+\.(?:jpe?g|png)))$/i;
const WIKIMEDIA_WIDTHS = [250, 500, 960];
const AURRAL_COVER =
  /\/api\/(?:playlists\/(?:artwork\/[^/?#]+|flow-templates\/[^/?#]+\/cover)|discover\/playlists\/[^/?#]+\/[^/?#]+\/cover)(?:\?|$)/;
const AURRAL_COVER_WIDTH = 1000;
const LIBRARY_COVER =
  /\/api\/(?:library\/(?:(?:albums|artists)\/[^/?#]+\/cover|artwork\/[^/?#]+\/[^/?#]+)|playlists\/track-artwork\/[^/?#]+)(?:\?|$)/;
export const LIBRARY_COVER_WIDTH = 1000;

const sizedAurralCover = (url: string, fullWidth: number): ImageSize[] => [
  ...RESIZED_IMAGE_WIDTHS.filter((width) => width < fullWidth).map((width) => ({
    url: `${url}${url.includes("?") ? "&" : "?"}w=${width}`,
    width,
  })),
  { url, width: fullWidth },
];

function parseCaaRelease(url: string) {
  const match = url.match(CAA_RELEASE) ?? url.match(CAA_CDN_RELEASE);
  const path = match?.[1];
  const ext = match?.[3];
  if (!path || !ext) return null;
  return {
    path: path.toLowerCase(),
    size: match[2] ?? null,
    ext: ext.toLowerCase(),
    fromOrigin: CAA_RELEASE.test(url),
  };
}

function caaImageSizes(url: string): ImageSize[] | null {
  const caaRelease = parseCaaRelease(url);
  if (caaRelease?.size) {
    const base = `${CAA_CDN_ORIGIN}${caaRelease.path}`;
    return COVER_ARCHIVE_WIDTHS.map((width) => ({
      url: `${base}-${width}${caaRelease.ext}`,
      width,
    }));
  }
  const archiveCover = url.match(CAA_COVER) ?? url.match(LIDARR_COVER);
  if (!archiveCover) return null;
  return COVER_ARCHIVE_WIDTHS.map((width) => ({
    url: `${archiveCover[1]}-${width}${archiveCover[2]}`,
    width,
  }));
}

export function preferredImage(url: string) {
  const release = parseCaaRelease(url);
  if (!release?.fromOrigin) return url;
  const suffix = release.size ? `-${release.size}` : "";
  return `${CAA_CDN_ORIGIN}${release.path}${suffix}${release.ext}`;
}

/** The smallest copy at least `width` wide, or the whole image. */
export const sizedImage = (url: string, width: number) =>
  (width > 0 && imageSizes(url).find((size) => size.width >= width)?.url) || preferredImage(url);

export function originalImage(url: string) {
  const deezer = url.match(DEEZER);
  if (deezer && Number(deezer[2]) < DEEZER_MAX_WIDTH) {
    return `${deezer[1]}${DEEZER_MAX_WIDTH}x${DEEZER_MAX_WIDTH}${deezer[3]}`;
  }
  const caaRelease = parseCaaRelease(url);
  if (caaRelease && !caaRelease.fromOrigin) {
    return `https://coverartarchive.org/release/${caaRelease.path}${caaRelease.ext}`;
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
  const show = url.match(TICKETMASTER);
  if (show) {
    return [
      { url: show[1] + "ARTIST_PAGE_3_2.jpg", width: 305 },
      { url: show[1] + "RETINA_PORTRAIT_3_2.jpg", width: 640 },
      { url: show[1] + "RETINA_LANDSCAPE_16_9.jpg", width: 1136 },
    ];
  }
  const archiveSizes = caaImageSizes(url);
  if (archiveSizes) return archiveSizes;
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
