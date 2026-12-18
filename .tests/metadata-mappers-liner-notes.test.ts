import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import * as v from "valibot";
import {
  albumSchema,
  artistDetailSchema,
  toNormalizedAlbum,
  toNormalizedArtist,
} from "../backend/services/providers/metadataMappers.ts";
import { buildArtistBase } from "../backend/routes/artists/shared/transform.ts";

test("normalizes artist relations without colliding with legacy URL links", () => {
  const raw = v.parse(artistDetailSchema, {
    id: "a74b1b7f-71a5-4011-9441-d0b5e4122711",
    name: "Radiohead",
    links: [{ type: "bandcamp", target: "https://radiohead.bandcamp.com" }],
    relations: [
      {
        id: "8ed2e0b3-aa4c-4e13-bec3-dc7393ed4d6b",
        name: "Thom Yorke",
        relation: "member",
        attributes: ["vocals", "guitar"],
        beginYear: 1985,
      },
      { id: "", name: "Invalid", relation: "member" },
    ],
  });

  const normalized = toNormalizedArtist(raw);
  assert.equal(normalized.artistRelations?.length, 1);
  assert.deepEqual(normalized.artistRelations?.[0], {
    id: "8ed2e0b3-aa4c-4e13-bec3-dc7393ed4d6b",
    name: "Thom Yorke",
    relation: "member",
    attributes: ["vocals", "guitar"],
    beginYear: 1985,
    endYear: null,
    ended: false,
  });

  const base = buildArtistBase("Radiohead", raw.id, normalized);
  assert.equal(base.relations[0]?.url.resource, "https://radiohead.bandcamp.com");
  assert.equal(base.artistRelations?.[0]?.name, "Thom Yorke");
});

test("normalizes album recordingCredits and recordingRelations cleanly and omits them when absent", () => {
  const recId = "c2345678-1234-4234-8234-1234567890ab";
  const raw = v.parse(albumSchema, {
    id: "b1392450-e666-3926-a536-22c65f834433",
    title: "OK Computer",
    recordingCredits: {
      [recId]: [
        {
          role: "producer",
          artistId: "d1392450-e666-3926-a536-22c65f834433",
          artistName: "Nigel Godrich",
        },
      ],
    },
    recordingRelations: {
      [recId]: {
        samples: [
          {
            recordingId: "e1392450-e666-3926-a536-22c65f834433",
            title: "Sampled Track",
            artistId: "f1392450-e666-3926-a536-22c65f834433",
            artistName: "Sample Artist",
          },
        ],
        isCover: true,
      },
    },
  });

  const album = toNormalizedAlbum(raw);
  assert.equal(album.recordingCredits?.[recId]?.[0]?.artistName, "Nigel Godrich");
  assert.equal(album.recordingRelations?.[recId]?.samples[0]?.title, "Sampled Track");
  assert.equal(album.recordingRelations?.[recId]?.isCover, true);

  const plain = toNormalizedAlbum(v.parse(albumSchema, { id: "rg-plain", title: "Plain" }));
  assert.equal(plain.recordingCredits, undefined);
  assert.equal(plain.recordingRelations, undefined);
});
