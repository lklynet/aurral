import * as v from "valibot";
import { archiveQuery, artistArchive } from "../../../../lib/artistArchive.ts";
import { artistReleaseKind } from "../../../../lib/artistDiscography.ts";
import { catalogEditions, extractReleaseLabels } from "../../../../lib/albumEditions.ts";
import { listsEveryTrack, selectAlbumRelease } from "../../../../lib/metadataRanking.ts";
import { rankTagSuggestions } from "../../../../lib/catalogGenres.ts";
import { musicbrainzGenres } from "../../../../lib/musicbrainzGenres.ts";
import { genreSlug } from "../../../../lib/metadataMappers.ts";
import { catalogPreviewPath } from "../../../../lib/deezerPreview.ts";
import { Hono } from "hono";
import { VARIOUS_ARTISTS_MBID } from "../../../../lib/artistCredit.ts";
import { selectBestArtistImage } from "../../../../lib/imageRanking.ts";
import {
  similarScoreToMatch,
  toLegacyReleaseGroupSummary,
  type NormalizedArtist,
  type NormalizedRelease,
} from "../../../../lib/metadataMappers.ts";
import type {
  ArtistDetailsResponse,
  ReleaseGroupTrack,
} from "../../utils/api/endpoints/artists.ts";
import { album, artist, artistPhoto, label, search, searchAlbums, genre } from "./catalog.ts";

function releaseGroup(item: NormalizedArtist["albums"][number], data: NormalizedArtist) {
  return {
    ...toLegacyReleaseGroupSummary(item, data),
    listenerCount: item.listeners || null,
    coverUrl: item.cover,
    ...(!item.typeKnown && { typeKnown: false }),
  };
}

function artistPage(data: NormalizedArtist, mode?: string) {
  const groups = data.albums
    .filter((a) => mode !== "discography" || artistReleaseKind(a) !== "archive")
    .map((item) => releaseGroup(item, data));
  const albums = new Map(data.albums.map((a) => [a.id, a]));
  return {
    id: data.id,
    name: data.name,
    ...(data.nativeName && { nativeName: data.nativeName }),
    "sort-name": data.sortName,
    disambiguation: data.disambiguation,
    "type-id": null,
    type: data.type,
    country: null,
    "life-span": { begin: null, end: null, ended: false },
    genres: data.genres,
    links: data.links,
    relations: data.links.map((link) => ({ type: link.type, url: { resource: link.target } })),
    artistRelations: data.artistRelations,
    rating: data.rating,
    listeners: data.listeners,
    bio: data.overview,
    tags: data.genres.map((name) => ({ name, count: 0 })),
    images: data.images.map(({ kind, url }, index) => ({
      image: url,
      front: index === 0,
      types: [kind],
    })),
    similar: data.similar.map(({ id, name, image, score }) => ({
      id,
      name,
      image,
      match: Math.round(100 * similarScoreToMatch(score)),
    })),
    topTracks: data.topTracks.map((track) => {
      const group = albums.get(track.albumId ?? "");
      return {
        id: track.recordingId,
        title: track.title,
        duration_ms: track.durationMs,
        album: group?.title ?? null,
        albumMbid: track.albumId,
        trackMbid: track.recordingId,
        artworkUrl: group?.cover ?? null,
        preview_url: catalogPreviewPath(data.name, track.title, track.durationMs, group?.title),
      };
    }),
    hasArchive: groups.length < data.albums.length,
    "release-groups": groups,
    "appears-on-release-groups": data.appearsOn.map((item) => ({
      ...toLegacyReleaseGroupSummary(item),
      listenerCount: item.listeners || null,
      coverUrl: item.cover,
    })),
    "appears-on-has-more": false,
    "release-group-count": groups.length,
    "release-count": groups.length,
  } satisfies ArtistDetailsResponse;
}

function tracks(
  release: NormalizedRelease | null | undefined,
  artist: string | undefined,
  title: string,
): ReleaseGroupTrack[] {
  if (!release) return [];
  return release.tracks.map((t, index) => {
    const position = t.trackPosition || t.trackNumber || index + 1;
    const discNumber = t.mediumNumber || 1;
    const id = t.recordingId || t.id;
    return {
      id,
      mbid: id,
      title: t.title,
      trackName: t.title,
      ...(t.nativeTitle && { nativeTitle: t.nativeTitle }),
      trackNumber: position,
      discNumber,
      discTitle: release.media.find((m) => m.position === discNumber)?.name || null,
      position,
      releaseMbid: release.id,
      length: t.durationMs,
      popular: !!t.popular,
      credits: t.credits,
      preview_url: catalogPreviewPath(
        t.credits?.[0]?.name.trim() || artist,
        t.title,
        t.durationMs,
        title,
      ),
    };
  });
}

function byScope(data: Awaited<ReturnType<typeof search>>, scope: string) {
  switch (scope) {
    case "label":
      return data.labels;
    case "track":
      return data.tracks;
    default:
      return data.artists;
  }
}

const groupPath = "/artists/release-group/:id";
export const entities = new Hono()
  .get("/search/unified", async (c) =>
    c.json(await search(c.req.query("q") || "", Number(c.req.query("limit")) || 5)),
  )
  .get("/discover/tags", (c) => {
    const { q = "", limit = "10" } = c.req.query();
    return c.json({
      tags: rankTagSuggestions(musicbrainzGenres, q.trim().toLowerCase()).slice(0, Number(limit)),
    });
  })
  .get("/search", async (c) => {
    const { q = "", scope = "artist", offset = "0", limit = "24" } = c.req.query();
    if (scope === "tag") {
      const result = await genre(genreSlug(q));
      const end = Number(offset) + Number(limit);
      const items = result.artists.slice(Number(offset), end).map((a) => ({
        ...a,
        type: "artist",
        sortName: a.name,
        imageUrl: a.image,
        tags: [result.name],
        genres: [result.name],
        inLibrary: false,
      }));
      return c.json({
        scope,
        query: q,
        count: result.artists.length,
        hasMore: end < result.artists.length,
        offset: Number(offset),
        items,
      });
    }
    const found =
      scope === "album"
        ? await searchAlbums(q, c.req.query("releaseTypes"), c.req.query("sort"))
        : byScope(await search(q, 50), scope);
    const end = Number(offset) + Number(limit);
    return c.json({
      scope,
      query: q,
      count: found.length,
      items: found.slice(Number(offset), end),
      total: found.length,
      hasMore: found.length > end,
      offset: Number(offset),
      limit: Number(limit),
    });
  })
  .get("/artists/:id", async (c) =>
    c.json(artistPage(await artist(c.req.param("id")), c.req.query("mode"))),
  )
  .get("/artists/:id/archive", async (c) => {
    const data = await artist(c.req.param("id"));
    const page = artistArchive(data.albums, v.parse(archiveQuery, c.req.query()));
    return c.json({ ...page, items: page.items.map((item) => releaseGroup(item, data)) });
  })
  .get("/artists/:id/preview", async (c) =>
    c.json({ tracks: artistPage(await artist(c.req.param("id"))).topTracks }),
  )
  .get("/artists/:id/image", async (c) => {
    const photo = await artistPhoto(c.req.param("id"));
    return photo?.startsWith("https://") ? c.redirect(photo) : c.notFound();
  })
  .get("/artists/:id/cover", async (c) => {
    const data = await artist(c.req.param("id"));
    return c.json({
      image: selectBestArtistImage(data.images)?.url ?? null,
      images: artistPage(data).images,
    });
  })
  .get("/artists/:id/similar", async (c) =>
    c.json({ artists: artistPage(await artist(c.req.param("id"))).similar }),
  )
  .get(groupPath, async (c) => {
    const group = await album(c.req.param("id"));
    return c.json({
      ...toLegacyReleaseGroupSummary(group, group.artists[0]),
      genres: group.genres,
      labels: extractReleaseLabels(selectAlbumRelease(group), group.labels),
      overview: group.overview,
      coverUrl: group.cover,
      recordingCredits: group.recordingCredits,
      recordingRelations: group.recordingRelations,
    });
  })
  .get(`${groupPath}/cover`, async (c) =>
    c.json({ coverUrl: (await album(c.req.param("id"))).cover }),
  )
  .get(`${groupPath}/cover/image`, async (c) => {
    const { cover } = await album(c.req.param("id"));
    return cover?.startsWith("https://") ? c.redirect(cover) : c.notFound();
  })
  .get(`${groupPath}/tracks`, async (c) => {
    const group = await album(c.req.param("id"));
    const requested = group.releases.find((r) => r.id === c.req.query("release"));
    return c.json(
      tracks(
        requested && listsEveryTrack(requested) ? requested : selectAlbumRelease(group),
        group.artists[0]?.name,
        group.title,
      ),
    );
  })
  .get(`${groupPath}/editions`, async (c) =>
    c.json(catalogEditions(await album(c.req.param("id")))),
  )
  .get("/labels/:id", async (c) => {
    const group = await label(c.req.param("id"), new URL(c.req.url).searchParams);
    return c.json({
      ...group,
      sort: c.req.query("sort") || "dateDesc",
      hasMore: group.offset + group.releases.length < group.filteredCount,
      releases: group.releases.map((r) => ({
        ...r,
        type: "album",
        artistMbid: r.artistId,
        primaryType: r.type,
        coverUrl: r.cover,
        status: "missing",
        inLibrary: false,
        isVariousArtists: r.artistId === VARIOUS_ARTISTS_MBID,
      })),
    });
  });
