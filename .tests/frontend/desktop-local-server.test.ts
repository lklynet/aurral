import assert from "node:assert/strict";
import { afterEach, test, vi } from "vite-plus/test";
import type { LocalServerState } from "../../lib/desktop.ts";
import { fakeDesktop } from "../helpers/fakeDesktop.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const loadDesktop = async () => {
  vi.stubGlobal("window", {});
  return import("../../frontend/src/utils/desktop.ts");
};

test("waiting on the local server catches a start that finishes before the reply arrives", async () => {
  const { whenLocalServerSettles } = await loadDesktop();
  const running: LocalServerState = { status: "running", networkAddress: null };
  const { bridge, emit } = fakeDesktop({
    "server:start": () => {
      emit("server:changed", { status: "starting" });
      emit("server:changed", running);
      return { status: "starting" };
    },
  });
  assert.deepEqual(await whenLocalServerSettles(bridge, "server:start"), running);
});

test("waiting on the local server returns a state that already settled", async () => {
  const { whenLocalServerSettles } = await loadDesktop();
  const failed: LocalServerState = { status: "failed", reason: "portInUse", detail: "" };
  const { bridge } = fakeDesktop({ "server:state": () => failed });
  assert.deepEqual(await whenLocalServerSettles(bridge, "server:state"), failed);
});
