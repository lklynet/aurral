import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  imageSizes,
  originalImage,
  preferredImage,
  resizedImageWidth,
} from "../../lib/imageSizes.ts";

const urlsByWidth = (url: string) =>
  Object.fromEntries(imageSizes(url).map((size) => [size.width, size.url]));

test("artwork from fanart, Deezer, the Lidarr image cache, AudioDB artist photos, and Aurral covers offers every size its host serves", () => {
  assert.deepEqual(urlsByWidth("https://assets.fanart.tv/fanart/plaid-4fe86e55a9e8e.jpg"), {
    200: "https://assets.fanart.tv/preview/plaid-4fe86e55a9e8e.jpg",
    400: "https://assets.fanart.tv/bigpreview/plaid-4fe86e55a9e8e.jpg",
  });
  assert.deepEqual(
    urlsByWidth("https://cdn-images.dzcdn.net/images/artist/638e69b9/1000x1000-000000-80-0-0.jpg"),
    {
      120: "https://cdn-images.dzcdn.net/images/artist/638e69b9/120x120-000000-80-0-0.jpg",
      250: "https://cdn-images.dzcdn.net/images/artist/638e69b9/250x250-000000-80-0-0.jpg",
      500: "https://cdn-images.dzcdn.net/images/artist/638e69b9/500x500-000000-80-0-0.jpg",
      1000: "https://cdn-images.dzcdn.net/images/artist/638e69b9/1000x1000-000000-80-0-0.jpg",
    },
  );
  assert.deepEqual(
    urlsByWidth(
      "https://coverartarchive.org/release/90ddfa72-e8c5-4f13-b021-5bd022fdab61/42063668060-1200.jpg",
    ),
    {
      250: "https://caa.aurral.org/release/90ddfa72-e8c5-4f13-b021-5bd022fdab61/42063668060-250.jpg",
      500: "https://caa.aurral.org/release/90ddfa72-e8c5-4f13-b021-5bd022fdab61/42063668060-500.jpg",
      1200: "https://caa.aurral.org/release/90ddfa72-e8c5-4f13-b021-5bd022fdab61/42063668060-1200.jpg",
    },
  );
  assert.equal(
    preferredImage(
      "https://coverartarchive.org/release/90ddfa72-e8c5-4f13-b021-5bd022fdab61/42063668060-1200.jpg",
    ),
    "https://caa.aurral.org/release/90ddfa72-e8c5-4f13-b021-5bd022fdab61/42063668060-1200.jpg",
  );
  assert.equal(
    originalImage(
      "https://caa.aurral.org/release/90ddfa72-e8c5-4f13-b021-5bd022fdab61/42063668060-500.jpg",
    ),
    "https://coverartarchive.org/release/90ddfa72-e8c5-4f13-b021-5bd022fdab61/42063668060.jpg",
  );
  assert.deepEqual(urlsByWidth("https://coverartarchive.org/release/r/1-1200.jpg"), {
    250: "https://coverartarchive.org/release/r/1-250.jpg",
    500: "https://coverartarchive.org/release/r/1-500.jpg",
    1200: "https://coverartarchive.org/release/r/1-1200.jpg",
  });
  const appleCover = "https://is1-ssl.mzstatic.com/image/thumb/Music124/v4/art.jpg/";
  assert.deepEqual(urlsByWidth(appleCover + "600x600bb.jpg"), {
    100: appleCover + "100x100bb.jpg",
    250: appleCover + "250x250bb.jpg",
    500: appleCover + "500x500bb.jpg",
    600: appleCover + "600x600bb.jpg",
  });
  assert.deepEqual(urlsByWidth("https://imagecache.lidarr.audio/v1/caa/r/1-1200.jpg"), {
    250: "https://imagecache.lidarr.audio/v1/caa/r/1-250.jpg",
    500: "https://imagecache.lidarr.audio/v1/caa/r/1-500.jpg",
    1200: "https://imagecache.lidarr.audio/v1/caa/r/1-1200.jpg",
  });
  assert.deepEqual(
    urlsByWidth("https://r2.theaudiodb.com/images/media/artist/thumb/byev521700402620.jpg"),
    {
      240: "https://r2.theaudiodb.com/images/media/artist/thumb/byev521700402620.jpg/small",
      360: "https://r2.theaudiodb.com/images/media/artist/thumb/byev521700402620.jpg/medium",
      700: "https://r2.theaudiodb.com/images/media/artist/thumb/byev521700402620.jpg",
    },
  );
  assert.deepEqual(
    urlsByWidth("https://upload.wikimedia.org/wikipedia/commons/4/4d/Four_Letter_Lie.jpg"),
    {
      250: "https://upload.wikimedia.org/wikipedia/commons/thumb/4/4d/Four_Letter_Lie.jpg/250px-Four_Letter_Lie.jpg",
      500: "https://upload.wikimedia.org/wikipedia/commons/thumb/4/4d/Four_Letter_Lie.jpg/500px-Four_Letter_Lie.jpg",
      960: "https://upload.wikimedia.org/wikipedia/commons/thumb/4/4d/Four_Letter_Lie.jpg/960px-Four_Letter_Lie.jpg",
    },
  );
  assert.deepEqual(imageSizes("https://upload.wikimedia.org/wikipedia/commons/4/4d/Band.webp"), []);
  assert.deepEqual(urlsByWidth("/api/playlists/artwork/p1?v=7:0"), {
    128: "/api/playlists/artwork/p1?v=7:0&w=128",
    256: "/api/playlists/artwork/p1?v=7:0&w=256",
    512: "/api/playlists/artwork/p1?v=7:0&w=512",
    1000: "/api/playlists/artwork/p1?v=7:0",
  });
  assert.equal(
    imageSizes("/api/discover/playlists/mix/m1/cover?v=ab")[0]?.url,
    "/api/discover/playlists/mix/m1/cover?v=ab&w=128",
  );
  assert.equal(
    imageSizes("/api/playlists/flow-templates/release-radar/cover?v=b4")[0]?.url,
    "/api/playlists/flow-templates/release-radar/cover?v=b4&w=128",
  );
  assert.deepEqual(urlsByWidth("/api/library/albums/42/cover?v=ab12cd34ef56"), {
    128: "/api/library/albums/42/cover?v=ab12cd34ef56&w=128",
    256: "/api/library/albums/42/cover?v=ab12cd34ef56&w=256",
    512: "/api/library/albums/42/cover?v=ab12cd34ef56&w=512",
    1000: "/api/library/albums/42/cover?v=ab12cd34ef56",
  });
  assert.deepEqual(urlsByWidth("/api/library/artists/7/cover"), {
    128: "/api/library/artists/7/cover?w=128",
    256: "/api/library/artists/7/cover?w=256",
    512: "/api/library/artists/7/cover?w=512",
    1000: "/api/library/artists/7/cover",
  });
  assert.deepEqual(urlsByWidth("/api/library/artwork/album/42?v=99"), {
    128: "/api/library/artwork/album/42?v=99&w=128",
    256: "/api/library/artwork/album/42?v=99&w=256",
    512: "/api/library/artwork/album/42?v=99&w=512",
    1000: "/api/library/artwork/album/42?v=99",
  });
  assert.deepEqual(urlsByWidth("/api/playlists/track-artwork/job-1?v=99"), {
    128: "/api/playlists/track-artwork/job-1?v=99&w=128",
    256: "/api/playlists/track-artwork/job-1?v=99&w=256",
    512: "/api/playlists/track-artwork/job-1?v=99&w=512",
    1000: "/api/playlists/track-artwork/job-1?v=99",
  });
  assert.deepEqual(imageSizes("/api/library/albums/42/cover/extra"), []);
  assert.deepEqual(imageSizes("/api/playlists/artwork/p1/preview?title=x"), []);
  assert.deepEqual(
    imageSizes("https://cdn-images.dzcdn.net/images/artist//1000x1000-000000-80-0-0.jpg"),
    [],
  );
  assert.deepEqual(imageSizes("https://imagecache.lidarr.audio/v1/caa/r/1.jpg"), []);
  assert.equal(
    originalImage("https://coverartarchive.org/release/r/1-500.jpg"),
    "https://coverartarchive.org/release/r/1.jpg",
  );
  assert.equal(
    originalImage("https://imagecache.lidarr.audio/v1/caa/r/1-500.jpg"),
    "https://imagecache.lidarr.audio/v1/caa/r/1.jpg",
  );
  assert.equal(
    originalImage("https://cdn-images.dzcdn.net/images/cover/638e69b9/250x250-000000-80-0-0.jpg"),
    "https://cdn-images.dzcdn.net/images/cover/638e69b9/1000x1000-000000-80-0-0.jpg",
  );
  assert.equal(
    originalImage("https://cdn-images.dzcdn.net/images/cover/638e69b9/1400x1400-000000-80-0-0.jpg"),
    "https://cdn-images.dzcdn.net/images/cover/638e69b9/1400x1400-000000-80-0-0.jpg",
  );
  assert.equal(
    originalImage("https://assets.fanart.tv/fanart/plaid-4fe86e55a9e8e.jpg"),
    "https://assets.fanart.tv/fanart/plaid-4fe86e55a9e8e.jpg",
  );
  assert.deepEqual(
    imageSizes("https://r2.theaudiodb.com/images/media/artist/thumb/byev521700402620.jpg/small"),
    [],
  );
});

test("a requested width rounds up to a size Aurral resizes to, and past the largest keeps the original", () => {
  assert.equal(resizedImageWidth(60), 128);
  assert.equal(resizedImageWidth(300), 512);
  assert.equal(resizedImageWidth(600), null);
  assert.equal(resizedImageWidth(0), null);
  assert.equal(resizedImageWidth(Number.NaN), null);
});

test("show artwork uses the provider’s responsive images and keeps the original as a fallback", () => {
  const url = "https://s1.ticketm.net/dam/a/08d/299fc82d-e360-4a32-be43-38875121308d_";
  assert.deepEqual(urlsByWidth(url + "SOURCE"), {
    305: url + "ARTIST_PAGE_3_2.jpg",
    640: url + "RETINA_PORTRAIT_3_2.jpg",
    1136: url + "RETINA_LANDSCAPE_16_9.jpg",
  });
  assert.equal(originalImage(url + "SOURCE"), url + "SOURCE");
  assert.deepEqual(imageSizes(url.replace("ticketm.net", "other.example") + "SOURCE"), []);
});
