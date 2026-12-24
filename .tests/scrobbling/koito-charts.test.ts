import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { listen } from "../helpers/honoApp.ts";
import { fetchKoitoTopArtists } from "../../backend/services/koitoClient.ts";

test("Koito charts use only the matching user's linked server and isolate cached results", async () => {
  const seen: Array<string | null> = [];
  const server = await listen({
    fetch(request: Request) {
      const auth = request.headers.get("authorization");
      seen.push(auth);
      return Response.json({
        items: [{ item: { musicbrainz_id: "artist", name: auth || "guest", listen_count: 2 } }],
      });
    },
  });
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const url = `http://127.0.0.1:${address.port}`;
    const alice = { baseUrl: `${url}/`, userId: 1, token: "alice", connectionRevision: "one" };
    const bob = { ...alice, userId: 2, token: "bob" };
    const first = await fetchKoitoTopArtists(url, 50, alice);
    assert.equal(first[0]?.artistName, "Token alice");
    await fetchKoitoTopArtists(url, 50, alice);
    await fetchKoitoTopArtists(url, 50, bob);
    await fetchKoitoTopArtists(url, 50, { ...alice, token: "new", connectionRevision: "two" });
    await fetchKoitoTopArtists(url, 50);
    await fetchKoitoTopArtists(`${url}/other`, 50, alice);
    assert.deepEqual(seen, ["Token alice", "Token bob", "Token new", null, null]);
  } finally {
    server.close();
  }
});
