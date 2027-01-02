import assert from "node:assert/strict";
import { afterEach, test, vi } from "vite-plus/test";
import { routeHostedRequest } from "../../hosted/worker.ts";

const id = "8a3e1c4f-59a8-457a-826c-fe961419a8ae";
const shell = "<html><head><title>Aurral</title></head><body></body></html>";

const open = async (
  path: string,
  { allow = true, hub = {} }: { allow?: boolean; hub?: unknown } = {},
) => {
  const assets = {
    fetch: async () =>
      new Response(shell, {
        headers: {
          "Content-Type": "text/html",
          "Content-Length": String(shell.length),
          ETag: '"1"',
        },
      }),
  };
  const response = await routeHostedRequest(new Request("https://music.aurral.org" + path), {
    CATALOG_LIMITER: { limit: async () => ({ success: allow }) },
    HUB: { fetch: async () => Response.json(hub) },
    STABLE: assets,
    NIGHTLY: assets,
  });
  return { response, html: await response.text() };
};

const tag = (html: string, name: string) =>
  new RegExp(`<meta (?:property|name)="${name}" content="([^"]*)" />`).exec(html)?.[1];

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("a shared artist link previews with the artist's name and photo", async () => {
  const fetch = vi.fn(async (_url: string) =>
    Response.json({
      name: "The Last Shadow Puppets",
      overview: "An English supergroup.\nFormed in 2007.",
      images: [
        { kind: "Banner", url: "https://img.aurral.org/artist/wide.webp" },
        { kind: "Poster", url: "https://img.aurral.org/artist/photo.webp" },
      ],
    }),
  );
  vi.stubGlobal("fetch", fetch);
  for (const path of [`/artist/${id}`, `/artist/${id}/albums`]) {
    const { response, html } = await open(path);
    assert.equal(tag(html, "og:title"), "The Last Shadow Puppets");
    assert.equal(tag(html, "og:description"), "An English supergroup. Formed in 2007.");
    assert.equal(tag(html, "og:image"), "https://img.aurral.org/artist/photo.webp");
    assert.equal(tag(html, "twitter:card"), "summary");
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(response.headers.has("Content-Length"), false);
    assert.equal(response.headers.has("ETag"), false);
  }
  assert.equal(fetch.mock.calls[0]?.[0], `https://data.aurral.org/v1/artist/${id}`);
});

test("a cached page shell never carries another page's title", async () => {
  // The service worker saves one shell for every /artist/ page.
  vi.stubGlobal("fetch", async () => Response.json({ name: "Radiohead" }));
  const { html } = await open(`/artist/${id}`);
  assert.match(html, /<title>Aurral<\/title>/);
});

test("a shared album link names the artist and falls back to its front cover", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      title: "The Age of the Understatement",
      artists: [{ name: "The Last Shadow Puppets" }],
      cover: null,
      images: [
        { kind: "Disc", url: "https://example.com/disc.jpg" },
        { kind: "Cover", url: "https://example.com/front.jpg" },
      ],
    }),
  );
  const { html } = await open(`/album/${id}?track=1`);
  assert.equal(tag(html, "og:title"), "The Age of the Understatement by The Last Shadow Puppets");
  assert.equal(tag(html, "og:image"), "https://example.com/front.jpg");
});

test("a playlist title cannot add markup to the page", async () => {
  const { html } = await open(`/discover/playlists/community/${id}`, {
    hub: {
      id,
      handle: "lee",
      manifest: {
        kind: "playlist",
        title: `"><script>alert(1)</script> $& it's`,
        tracks: [{ title: "Airbag", artistName: "Radiohead" }],
      },
    },
  });
  assert.equal(
    tag(html, "og:title"),
    "&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt; $&amp; it's",
  );
  assert.equal(tag(html, "og:description"), "Playlist by @lee, 1 song");
  assert.equal(html.includes("<script>"), false);
});

test("pages still open with a general preview when there is nothing to look up", async () => {
  const fetch = vi.fn(async () => Response.json({ name: "Radiohead" }));
  vi.stubGlobal("fetch", fetch);
  for (const path of ["/", "/artist/not-an-id", "/album/new", "/search?q=x"]) {
    const { html } = await open(path);
    assert.equal(tag(html, "og:title"), "Aurral", path);
    assert.match(tag(html, "og:image") ?? "", /aurral-icon-512\.png$/, path);
  }
  const limited = await open(`/artist/${id}`, { allow: false });
  assert.equal(tag(limited.html, "og:title"), "Aurral");
  assert.equal(fetch.mock.calls.length, 0);
});

test("a failed or slow lookup never holds up the page", async () => {
  for (const reply of [
    async () => new Response(null, { status: 500 }),
    async () => Response.json(["unexpected"]),
    async () => Promise.reject(new Error("offline")),
  ]) {
    vi.stubGlobal("fetch", reply);
    const { response, html } = await open(`/artist/${id}`);
    assert.equal(response.status, 200);
    assert.equal(tag(html, "og:title"), "Aurral");
  }

  vi.useFakeTimers();
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  const slow = open(`/artist/${id}`);
  await vi.advanceTimersByTimeAsync(1500);
  assert.equal(tag((await slow).html, "og:title"), "Aurral");
});
