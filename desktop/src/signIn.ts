import http from "node:http";
import type { SignInCallback, SignInCallbackPath } from "../../lib/desktop.ts";

const SIGN_IN_TIMEOUT_MS = 10 * 60_000;

const page = (message: string, autoClose = false) =>
  `<!doctype html><meta charset="utf-8"><title>Aurral</title><style>body{margin:0;display:grid;place-items:center;min-height:100vh;background:#000;color:#fff;font:16px system-ui,sans-serif}</style><p>${message}</p>${autoClose ? "<script>window.close()</script>" : ""}`;

type Pending = {
  server: http.Server;
  callbackPath: SignInCallbackPath;
  redirectUri: string;
  settle: (result: SignInCallback) => void;
  result: Promise<SignInCallback>;
};

const isValidOidcAuthorizeUrl = (url: URL, redirectUri: string) =>
  (url.protocol === "https:" || url.protocol === "http:") &&
  !url.username &&
  !url.password &&
  url.pathname.endsWith("/api/auth/oidc/login") &&
  url.searchParams.get("app_redirect") === redirectUri &&
  Boolean(url.searchParams.get("code_challenge"));

const isValidDesktopProviderSignInUrl = (url: URL, redirectUri: string) =>
  /^\/account\/sign-in\/[a-z0-9-]+$/i.test(url.pathname) &&
  url.searchParams.get("desktop") === "1" &&
  url.searchParams.get("redirect_uri") === redirectUri &&
  Boolean(url.searchParams.get("code_challenge")) &&
  Boolean(url.searchParams.get("state"));

const isValidAuthorizeUrl = (url: URL, current: Pending, hubOrigin: string) => {
  if (current.callbackPath === "/api/auth/oidc/callback") {
    return isValidOidcAuthorizeUrl(url, current.redirectUri);
  }
  if (url.origin !== hubOrigin) return false;
  if (current.callbackPath === "/api/auth/hub/callback") {
    return (
      url.pathname === "/sign-in" &&
      Boolean(url.searchParams.get("request")) &&
      Boolean(url.searchParams.get("state"))
    );
  }
  return (
    (url.pathname === "/connect/authorize" &&
      url.searchParams.get("redirect_uri") === current.redirectUri) ||
    isValidDesktopProviderSignInUrl(url, current.redirectUri)
  );
};

const parseCallbackOutcome = (url: URL, callbackPath: SignInCallbackPath): SignInCallback => {
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (callbackPath === "/api/auth/oidc/callback") {
    if (code) return { code, state: state ?? "" };
    return { error: url.searchParams.get("error") ?? "failed" };
  }
  if (code && state) return { code, state };
  return { error: url.searchParams.get("error") ?? "failed" };
};

export function createSignIn({
  hubOrigin,
  openExternal,
  onReturn,
}: {
  hubOrigin: string;
  openExternal: (url: string) => Promise<void>;
  onReturn: () => void;
}) {
  let pending: Pending | null = null;

  const cancel = () => {
    pending?.settle({ error: "cancelled" });
    pending?.server.close();
    pending = null;
  };

  const begin = async (callbackPath: SignInCallbackPath = "/connect/callback") => {
    cancel();
    let settle: (result: SignInCallback) => void = () => {};
    const result = new Promise<SignInCallback>((resolve) => {
      settle = resolve;
    });
    const server = http.createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== callbackPath) {
        response.writeHead(404).end();
        return;
      }
      const outcome = parseCallbackOutcome(url, callbackPath);
      response
        .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
        .end(
          page(
            "error" in outcome
              ? "Sign-in didn't finish. Go back to Aurral and try again."
              : "You're signed in. You can close this tab.",
            !("error" in outcome),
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
    const redirectUri = `http://127.0.0.1:${port}${callbackPath}`;
    pending = { server, callbackPath, redirectUri, settle, result };
    setTimeout(() => {
      if (pending?.server === server) cancel();
    }, SIGN_IN_TIMEOUT_MS).unref();
    return redirectUri;
  };

  const finish = async (authorizeUrl: string): Promise<SignInCallback> => {
    const current = pending;
    if (!current) return { error: "not_started" };
    if (!URL.canParse(authorizeUrl)) {
      cancel();
      return { error: "invalid_request" };
    }
    const url = new URL(authorizeUrl);
    if (!isValidAuthorizeUrl(url, current, hubOrigin)) {
      cancel();
      return { error: "invalid_request" };
    }
    try {
      await openExternal(url.toString());
    } catch {
      cancel();
      return { error: "failed" };
    }
    return current.result;
  };

  return { begin, finish, cancel };
}
