import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { API_FEATURES } from "../../lib/apiContract.ts";
import { parseServerProbe } from "../../lib/desktop.ts";
import { resolveVersionSkew } from "../../lib/versionSkew.ts";

test("parseServerProbe reads api.version and defaults legacy responses to 1", () => {
  assert.equal(
    parseServerProbe({ appVersion: "2.15.0", api: { version: 2, features: ["desktopApp"] } })
      ?.apiVersion,
    2,
  );
  assert.equal(parseServerProbe({ appVersion: "1.9.0" })?.apiVersion, 1);
  assert.equal(parseServerProbe({ appVersion: "1.9.0", api: { version: 0 } })?.apiVersion, 1);
});

test("resolveVersionSkew returns null when versions match or the server is ahead", () => {
  const all = [...API_FEATURES];
  assert.equal(
    resolveVersionSkew({ serverVersion: "2.15.0", clientVersion: "2.15.0", serverFeatures: all }),
    null,
  );
  assert.equal(
    resolveVersionSkew({ serverVersion: "2.16.0", clientVersion: "2.15.0", serverFeatures: all }),
    null,
  );
  assert.equal(
    resolveVersionSkew({
      serverVersion: "nightly.1301+e8c26bb",
      clientVersion: "2.15.0",
      serverFeatures: all,
    }),
    null,
  );
  assert.equal(
    resolveVersionSkew({
      serverVersion: "nightly.1320+bbbbbbb",
      clientVersion: "nightly.1301+e8c26bb",
      serverFeatures: all,
    }),
    null,
  );
  assert.equal(
    resolveVersionSkew({
      serverVersion: "e8c26bb",
      clientVersion: "2.15.0",
      serverFeatures: all,
    }),
    null,
  );
});

test("resolveVersionSkew flags servers that are behind by version or missing features", () => {
  const all = [...API_FEATURES];
  assert.deepEqual(
    resolveVersionSkew({ serverVersion: "2.14.0", clientVersion: "2.15.0", serverFeatures: all }),
    { serverVersion: "2.14.0", clientVersion: "2.15.0" },
  );
  assert.deepEqual(
    resolveVersionSkew({
      serverVersion: "nightly.1290+aaaaaaa",
      clientVersion: "nightly.1301+e8c26bb",
      serverFeatures: all,
    }),
    { serverVersion: "nightly.1290+aaaaaaa", clientVersion: "nightly.1301+e8c26bb" },
  );
  assert.deepEqual(
    resolveVersionSkew({
      serverVersion: "2.15.0",
      clientVersion: "nightly.1301+e8c26bb",
      serverFeatures: all,
    }),
    { serverVersion: "2.15.0", clientVersion: "nightly.1301+e8c26bb" },
  );
  assert.deepEqual(
    resolveVersionSkew({
      serverVersion: "nightly.900+oldsha1",
      clientVersion: "2.15.0",
      serverFeatures: all.filter((feature) => feature !== "friendLibraries"),
    }),
    { serverVersion: "nightly.900+oldsha1", clientVersion: "2.15.0" },
  );
});
