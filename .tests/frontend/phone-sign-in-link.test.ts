import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { phoneSignInLink } from "../../frontend/src/utils/phoneSignInLink.ts";

const appOrigin = "https://music.aurral.org";
const own = { appOrigin, hosted: false, hasPairPage: true };

test.each([
  [
    "a server at home opens its own page",
    { ...own, address: "http://192.168.1.5:3001/music" },
    "http://192.168.1.5:3001/music/pair#CODE",
  ],
  [
    "Connect works away from home, so it wins",
    { ...own, address: "http://localhost:3001", connectUrl: "https://home.aurral.dev" },
    "https://music.aurral.org/pair#CODE.https://home.aurral.dev",
  ],
  [
    "music.aurral.org stays in the web app, also with an older server",
    { appOrigin, hosted: true, hasPairPage: false, address: "https://music.example.com" },
    "https://music.aurral.org/pair#CODE.https://music.example.com",
  ],
  ["a phone can't open localhost", { ...own, address: "http://localhost:3001" }, undefined],
  ["a phone can't open 127.0.0.1", { ...own, address: "http://127.0.0.1:2875" }, undefined],
  [
    "an older server has no page for it",
    { appOrigin, hosted: true, hasPairPage: false, address: "http://192.168.1.5:3001" },
    undefined,
  ],
])("%s", (_name, options, expected) => {
  assert.equal(phoneSignInLink(options)?.("CODE"), expected);
});
