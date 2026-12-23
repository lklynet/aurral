const { document, location, history, sessionStorage } = globalThis;
async function finish() {
  if (location.pathname !== "/sso/complete") return;
  const params = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, "", location.pathname);
  const code = params.get("code");
  const provider = params.get("provider") || "oidc";
  let next = sessionStorage.getItem("returnTo") || "/";
  sessionStorage.removeItem("returnTo");
  if (!/^\/(?!\/)/.test(next) || next.includes("\\")) next = "/";
  try {
    if (!code || !["google", "oidc", "hub"].includes(provider)) throw Error();
    const r = await fetch("/api/auth/" + provider + "/exchange", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
    const data = await r.json();
    if (!r.ok) throw Error();
    if (data.token) sessionStorage.setItem("eden", data.token);
    else if (data.linked) next = "/?settings=profile";
    else throw Error();
  } catch {
    globalThis.signInFailure = true;
  }
  history.replaceState(null, "", next);
}
await Promise.all([
  finish(),
  document.fonts.load("400 14px Jakarta"),
  document.fonts.load("800 36px Archivo"),
]);
document.querySelector("#surface").hidden = false;
await import(new URL("./start.js", import.meta.url).href);
