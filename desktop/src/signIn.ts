import { shell } from "electron";
import http from "node:http";
import type { SignInCallback } from "../../lib/desktop.ts";

const SIGN_IN_TIMEOUT_MS = 10 * 60_000;

const page = (message: string) =>
  `<!doctype html><meta charset="utf-8"><title>Aurral</title><style>body{margin:0;display:grid;place-items:center;min-height:100vh;background:#000;color:#fff;font:16px system-ui,sans-serif}</style><p>${message}</p>`;

type Pending = {
  server: http.Server;
  redirectUri: string;
  settle: (result: SignInCallback) => void;
  result: Promise<SignInCallback>;
};

export function createSignIn({ hubOrigin, onReturn }: { hubOrigin: string; onReturn: () => void }) {
  let pending: Pending | null = null;

  const cancel = () => {
    pending?.settle({ error: "cancelled" });
    pending?.server.close();
    pending = null;
  };

  const begin = async () => {
    cancel();
    let settle: (result: SignInCallback) => void = () => {};
    const result = new Promise<SignInCallback>((resolve) => {
      settle = resolve;
    });
    const server = http.createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/connect/callback") {
        response.writeHead(404).end();
        return;
      }
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const outcome: SignInCallback =
        code && state ? { code, state } : { error: url.searchParams.get("error") ?? "failed" };
      response
        .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
        .end(
          page(
            "error" in outcome
              ? "Sign-in didn't finish. Go back to Aurral and try again."
              : "You're signed in. Go back to Aurral.",
          ),
        );
      settle(outcome);
      server.close();
      if (pending?.server === server) pending = null;
      onReturn();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const redirectUri = `http://127.0.0.1:${port}/connect/callback`;
    pending = { server, redirectUri, settle, result };
    setTimeout(() => {
      if (pending?.server === server) cancel();
    }, SIGN_IN_TIMEOUT_MS).unref();
    return redirectUri;
  };

  const finish = async (authorizeUrl: string): Promise<SignInCallback> => {
    const current = pending;
    if (!current) return { error: "not_started" };
    const url = new URL(authorizeUrl);
    const valid =
      url.origin === hubOrigin &&
      url.pathname === "/connect/authorize" &&
      url.searchParams.get("redirect_uri") === current.redirectUri;
    if (!valid) {
      cancel();
      return { error: "invalid_request" };
    }
    await shell.openExternal(url.toString());
    return current.result;
  };

  return { begin, finish, cancel };
}
