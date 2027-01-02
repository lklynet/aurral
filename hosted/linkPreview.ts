import * as v from "valibot";
import { selectAlbumCover, selectBestArtistImage } from "../lib/imageRanking.ts";
import { sizedImage } from "../lib/imageSizes.ts";
import { playlistSchema } from "../lib/publicPlaylist.ts";
import { parseShareManifest } from "../lib/shareManifest.ts";
import { serveCatalog, type CatalogEnv } from "./metadataProvider.ts";

type Preview = { title: string; description?: string | null; image?: string | null };

const LOOKUP_TIMEOUT_MS = 1500;
const MAX_DESCRIPTION = 200;
const IMAGE_WIDTH = 500;
const general = {
  title: "Aurral",
  description: "Find new music, get it, and play it, all on your own server.",
  image: "https://music.aurral.org/icons/aurral-icon-512.png",
};

const name = v.pipe(v.string(), v.nonEmpty());
const images = v.nullish(v.array(v.object({ kind: v.nullish(v.string()), url: v.string() })));
const artistSchema = v.object({ name, overview: v.nullish(v.string()), images });
const albumSchema = v.object({
  title: name,
  artists: v.nullish(v.array(v.object({ name }))),
  overview: v.nullish(v.string()),
  cover: v.nullish(v.string()),
  images,
});

const previews: Record<string, (data: unknown) => Preview | null> = {
  artist(data) {
    const artist = v.parse(artistSchema, data);
    return {
      title: artist.name,
      description: artist.overview,
      image: selectBestArtistImage(artist.images)?.url,
    };
  },
  album(data) {
    const album = v.parse(albumSchema, data);
    const artist = album.artists?.[0]?.name;
    return {
      title: artist ? `${album.title} by ${artist}` : album.title,
      description: album.overview,
      image: album.cover || selectAlbumCover(album.images)?.url,
    };
  },
  community(data) {
    const { handle, manifest } = v.parse(playlistSchema, data);
    const playlist = parseShareManifest(manifest);
    if (playlist?.kind !== "playlist") return null;
    const count = playlist.tracks.length;
    return {
      title: playlist.title,
      description: `Playlist by @${handle}, ${count} ${count === 1 ? "song" : "songs"}`,
    };
  },
};

async function lookUp(request: Request, env: CatalogEnv): Promise<Preview | null> {
  const url = new URL(request.url);
  const [, kind, id] =
    /^\/(?:discover\/playlists\/)?(artist|album|community)\/([0-9a-f-]{36})(?:\/|$)/i.exec(
      url.pathname,
    ) ?? [];
  const preview = kind && previews[kind];
  if (!preview) return null;
  const response = await serveCatalog(
    new Request(new URL(`/catalog/${kind}/${id}`, url), {
      headers: { "CF-Connecting-IP": request.headers.get("CF-Connecting-IP") ?? "unknown" },
    }),
    env,
  );
  return response.ok ? preview(await response.json()) : null;
}

const escapeAttribute = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

function summarize(value: string) {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > MAX_DESCRIPTION
    ? line.slice(0, MAX_DESCRIPTION).replace(/\s+\S*$/, "") + "…"
    : line;
}

export async function addLinkPreview(html: string, request: Request, env: CatalogEnv) {
  const timeout = new Promise<null>((resolve) => setTimeout(resolve, LOOKUP_TIMEOUT_MS, null));
  const found = await Promise.race([lookUp(request, env).catch(() => null), timeout]);
  const { title, description, image } = found ?? general;
  const tags = [
    ["property", "og:site_name", "Aurral"],
    ["property", "og:type", "website"],
    ["property", "og:title", title],
    ["property", "og:description", summarize(description || general.description)],
    ["property", "og:image", image ? sizedImage(image, IMAGE_WIDTH) : general.image],
    ["name", "twitter:card", "summary"],
  ] as const;
  const markup = tags
    .map(([key, tag, value]) => `<meta ${key}="${tag}" content="${escapeAttribute(value)}" />`)
    .join("\n    ");
  // The <title> stays as it is: the service worker reuses one page shell for every artist.
  return html.replace("</head>", () => `  ${markup}\n  </head>`);
}
