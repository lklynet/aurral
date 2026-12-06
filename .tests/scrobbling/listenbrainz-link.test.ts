import { test, afterAll } from "vite-plus/test";
import * as v from "valibot";
import assert from "node:assert/strict";
import { signedInAs, listen } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";
import { setupIsolatedBackend, cleanupIsolatedState } from "../helpers/backendTestHarness.ts";

const [isolatedState, { userOps }, { api }, { scrobbleConnectionStore }, { getListenHistory }] =
  await setupIsolatedBackend(
    "listenbrainz-link",
    () => import("../../backend/db/helpers/index.ts"),
    () => import("../../backend/routes/api.ts"),
    () => import("../../backend/services/scrobbleConnectionStore.ts"),
    () => import("../../backend/services/listeningHistory.ts"),
  );

const servers: Awaited<ReturnType<typeof listen>>[] = [];

afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  await cleanupIsolatedState(isolatedState);
});

const fakeListenbrainz = async (apiToken: string) => {
  const server = await listen({
    fetch: (request: Request) => {
      const valid =
        new URL(request.url).pathname === "/1/validate-token" &&
        request.headers.get("authorization") === `Token ${apiToken}`;
      return Response.json(
        { valid, user_name: valid ? "listener" : null },
        { status: valid ? 200 : 401 },
      );
    },
  });
  servers.push(server);
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
};

test("a custom ListenBrainz-compatible server validates the token there and is stored", async () => {
  const user = userOps.createUser("listener-custom", "hash", "user");
  assert.ok(user);
  const url = await fakeListenbrainz("custom-token");

  const response = await signedInAs(testUser(user.id))
    .route("/", api)
    .request("/scrobbling/listenbrainz/link", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url, token: "custom-token" }),
    });

  assert.equal(response.status, 200);
  const connection = scrobbleConnectionStore.getConnection(user.id, "listenbrainz");
  assert.equal(connection?.token, "custom-token");
  assert.equal(connection?.baseUrl, url);
  assert.equal(getListenHistory(user.id).listenbrainz, null);

  const statusResponse = await signedInAs(testUser(user.id))
    .route("/", api)
    .request("/scrobbling/status");
  const statusJson: unknown = await statusResponse.json();
  const status = v.parse(
    v.looseObject({ listenbrainz: v.looseObject({ baseUrl: v.string() }) }),
    statusJson,
  );
  assert.equal(status.listenbrainz.baseUrl, url);
});

test("an invalid custom ListenBrainz server URL is rejected", async () => {
  const user = userOps.createUser("listener-invalid", "hash", "user");
  assert.ok(user);

  const response = await signedInAs(testUser(user.id))
    .route("/", api)
    .request("/scrobbling/listenbrainz/link", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "ftp://listenbrainz.local", token: "custom-token" }),
    });

  assert.equal(response.status, 400);
  assert.equal(scrobbleConnectionStore.getConnection(user.id, "listenbrainz"), null);
});
