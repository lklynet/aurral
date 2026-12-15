import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as v from "valibot";
import { test } from "vite-plus/test";
import { AurralApi } from "../aurral.ts";
import { api, aurralRows, ports, until } from "./eden.ts";

test("a listener without download access can save a missing song but cannot queue it", async () => {
  const listener = new AurralApi(ports);
  const credentials = { username: `listener-${randomUUID().slice(0, 8)}`, password: randomUUID() };
  const { id } = v.parse(
    v.object({ id: v.number() }),
    await api.post("/users", {
      ...credentials,
      permissions: { accessPlaylists: true, addAlbum: false, addArtist: false },
    }),
  );
  try {
    await listener.login(credentials);
    const song = { artistName: "Eden", trackName: credentials.username };
    const { playlistId } = v.parse(
      v.object({ playlistId: v.string() }),
      await listener.post("/playlists/static-playlists", { name: "Saved songs", tracks: [song] }),
    );
    const job = await until(
      "the playlist to keep the missing song",
      async () =>
        aurralRows(
          "SELECT j.status FROM playlist_tracks p JOIN download_jobs j ON j.id=p.canonical_job_id WHERE p.playlist_id=?",
          playlistId,
        )[0],
    );
    assert.equal(job.status, "saved");
    await assert.rejects(listener.post("/library/downloads/track", song), /answered 403/);
  } finally {
    await api.request("DELETE", `/users/${id}`);
  }
});
