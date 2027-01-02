import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { connectSettingsUrl } from "../../web/connect.js";

test("the trial button opens Connect settings on the address someone typed", () => {
  const cases = [
    ["http://192.168.1.10:3001", "http://192.168.1.10:3001/?settings=connect"],
    [" 192.168.1.10:3001/ ", "http://192.168.1.10:3001/?settings=connect"],
    ["localhost:3001", "http://localhost:3001/?settings=connect"],
    [
      "https://music.example.com/discover?q=a#b",
      "https://music.example.com/discover?settings=connect",
    ],
  ] as const;
  for (const [typed, url] of cases) assert.equal(connectSettingsUrl(typed), url);
});

test("the trial button refuses anything that is not a web address", () => {
  for (const typed of ["", "my server", "javascript://alert(1)", "file:///etc/passwd"]) {
    assert.equal(connectSettingsUrl(typed), null);
  }
});
