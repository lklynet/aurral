import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import {
  MATCH,
  matchQuality,
  parseSearchQuery,
  searchDocument,
} from "../../backend/services/searchText.ts";

test("parseSearchQuery keeps each distinct word as a term", () => {
  assert.deepEqual(parseSearchQuery("AC/DC")?.terms, ["ac", "dc"]);
  assert.deepEqual(parseSearchQuery("as long as you love me")?.terms, [
    "as",
    "long",
    "you",
    "love",
    "me",
  ]);
  assert.deepEqual(parseSearchQuery("U2 One")?.terms, ["u2", "one"]);
  assert.deepEqual(parseSearchQuery("Beyoncé & Jay-Z")?.terms, ["beyonce", "and", "jay", "z"]);
  assert.deepEqual(parseSearchQuery("हनुमान चालीसा")?.terms, ["हनुमान", "चालीसा"]);
  assert.equal(parseSearchQuery(" -- "), null);
});

test("matchQuality ignores case, punctuation, diacritics and a leading article, and keeps a word's vowel signs", () => {
  const cases: [query: string, text: string, quality: number][] = [
    ["acdc", "AC/DC", MATCH.exact],
    ["ac dc", "AC/DC", MATCH.exact],
    ["sigur ros", "Sigur Rós", MATCH.exact],
    ["beatles", "The Beatles", MATCH.exact],
    ["dont stop me now", "Don’t Stop Me Now", MATCH.exact],
    ["radio", "Radiohead", MATCH.prefix],
    ["love me as long as you", "As Long As You Love Me", MATCH.words],
    ["the used", "The 1975", MATCH.none],
    ["backstreet boys", "Backstreet", MATCH.words],
    ["backstreet boys", "Boys", MATCH.none],
    ["हनुमान चालीसा", "हनुमान चालीसा", MATCH.exact],
    ["हनुमान चालीसा", "श्री हनुमान चालीसा भजन", MATCH.words],
    ["हनुमान चालीसा", "लता मंगेशकर - सलिल चौधुरी सदाबहार हिन्दी गीत संग्रह", MATCH.none],
    ["हनुमान चालीसा", "कृष्ण भजन", MATCH.none],
  ];
  for (const [query, text, quality] of cases) {
    const parsed = parseSearchQuery(query);
    assert.ok(parsed);
    assert.equal(matchQuality(parsed, text), quality, `${query} -> ${text}`);
  }
});

test("searchDocument keys every field once so terms match across fields", () => {
  assert.equal(
    searchDocument("Lantern Song", "Harbor Collective\u001fHarbor Collective", "Quiet Harbor"),
    "lanternsong harborcollective quietharbor",
  );
});
