import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { mediaAddress } from "../../lib/tv.ts";

const from = (address: string) => mediaAddress(address, 28775);

test("media from a bare IP address over http goes through the app", () => {
  assert.equal(from("http://192.168.1.5:3001"), "http://192-168-1-5-3001.localhost:28775");
  assert.equal(from("http://10.0.0.2"), "http://10-0-0-2-80.localhost:28775");
  assert.equal(from("http://[fd00::12]:3001"), "http://fd00--12-3001.localhost:28775");
  assert.equal(from("http://192.168.1.5/music"), "http://192-168-1-5-80.localhost:28775/music");
});

test("everything WebView already loads stays as it is", () => {
  for (const address of [
    "https://192.168.1.5:3001",
    "https://music.example.com",
    "http://nas.local:3001",
    "http://127.0.0.1:3001",
  ]) {
    assert.equal(from(address), address);
  }
});
