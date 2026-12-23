// The host owns credential controls and session storage. Blood only sees the
// current step, available providers, validation messages and a public link code.
(() => {
  const { line, command } = globalThis.AurralClient;
  const fail = (message) => line("invalid", message);
  command("auth", async (p, [op, index]) => {
    const { host, bootstrap: boot, cache } = p;
    async function accept(data, welcome = false) {
      if (!data?.token) return fail("Sign-in failed. Try again.");
      host.replaceSession(data.token);
      cache.clear();
      return welcome ? "authenticated\twelcome" : "authenticated";
    }
    if (op === "login") {
      if (boot.oidcOnly && boot.oidcEnabled)
        return fail("Password sign-in is turned off. Sign in with SSO.");
      const { username, password } = host.credentials();
      if (!username?.trim() || !password) return fail("Enter a username and password.");
      const r = await p.signIn("/auth/login", { username: username.trim(), password });
      if (r.status === 429)
        return fail("Too many sign-in attempts. Wait a few minutes, then try again.");
      if (r.status === 401 || r.status === 400) return fail("Invalid username or password");
      if (r.status !== 200) return fail("Couldn't sign in. Check the server connection.");
      return accept(r.data);
    }
    if (
      (op === "oidc" && boot.oidcEnabled) ||
      (op === "google" && boot.googleLoginEnabled) ||
      (op === "hub" && boot.hubSignInEnabled)
    ) {
      const data = await host.authorize(op, boot.hubSignInOrigin);
      if (data?.error === "cancelled") return "options";
      if (data?.error) return fail("Sign-in didn’t finish. Try again.");
      return data === undefined ? "waiting" : accept(data);
    }
    if (!boot.onboardingRequired) throw Error("Setup is unavailable.");
    async function folder() {
      if (!cache.has("folder")) {
        const suggestion = await p.request("/filesystem/browse").catch(() => null);
        cache.set("folder", suggestion?.suggestedDownloadFolder || "");
      }
      return line("folder", cache.get("folder"));
    }
    if (op === "browse") {
      const current = cache.get("browser");
      const path =
        index === undefined ? host.credentials().folder?.trim() : current?.paths[Number(index)];
      if (index !== undefined && !path) return fail("Select a folder from the list.");
      const data = await p.request(
        "/filesystem/browse" + (path ? "?path=" + encodeURIComponent(path) : ""),
      );
      if (index === undefined) cache.set("folder", path);
      const entries = [
        ...(data.parent ? [{ name: "..", path: data.parent }] : []),
        ...data.entries,
      ];
      cache.set("browser", { path: data.path, paths: entries.map((d) => d.path) });
      return [line("browse", data.path), ...entries.map((d) => line(d.name))].join("\n");
    }
    if (op === "choose" || op === "close") {
      if (op === "choose" && cache.has("browser")) {
        const path = host.credentials().folder?.trim() || cache.get("browser").path;
        const result = await p.request("/filesystem/ensure", "POST", { path });
        cache.set("folder", result.path);
      }
      cache.delete("browser");
      return folder();
    }
    if (op === "setup") {
      const { username, password, confirm } = host.credentials();
      if (!username?.trim()) return fail("Enter a username.");
      if (!password || password.length < 8) return fail("Password must be at least 8 characters.");
      if (confirm !== password) return fail("Passwords do not match.");
      cache.set("setup", {
        authUser: username.trim(),
        authPassword: password,
        useHubAccount: false,
      });
      return folder();
    }
    if (op === "linked") {
      const user = host.credentials().username?.trim();
      if (!user || !cache.get("handle")) return fail("Enter a username.");
      cache.set("setup", { authUser: user, useHubAccount: true });
      return folder();
    }
    if (op === "cancel" || op === "back") {
      if (op === "back") {
        cache.set("folder", host.credentials().folder?.trim());
        return cache.get("setup")?.useHubAccount
          ? line("linked", cache.get("handle"), cache.get("setup").authUser)
          : "setup";
      }
      if (cache.has("handle")) await p.request("/onboarding/hub-link", "DELETE");
      cache.delete("handle");
      cache.delete("setup");
      cache.delete("email");
      return "welcome";
    }
    if (op === "finish" && cache.has("setup")) {
      const { folder } = host.credentials();
      const downloadFolderPath = folder?.trim() || undefined;
      const r = await p.signIn("/onboarding/complete", {
        ...cache.get("setup"),
        downloadFolderPath,
      });
      if (r.status !== 200 && r.status !== 201)
        return fail("Couldn't finish setup. Check the username and folder.");
      return accept(r.data, true);
    }
    if (!boot.hubOrigin) throw Error("Account linking is unavailable.");
    if (op === "terms" || op === "privacy") {
      host.open(boot.hubOrigin + "/" + op);
      return "welcome";
    }
    if (op === "welcome" || op === "resend") {
      const email = op === "resend" ? cache.get("email") : host.credentials().email?.trim();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        return fail("Enter a valid email address.");
      const result = await host.account("welcome", boot.hubOrigin, { email });
      if (!result.ok)
        return fail(
          result.error === "rate_limited"
            ? "Too many attempts. Try again later."
            : "Couldn't send the code. Try again.",
        );
      cache.set("email", email);
      return line("verify", email);
    }
    if (["verify", "handle", "connect-google", "connect-github", "connect-discord"].includes(op)) {
      const fields = {};
      if (op === "verify") {
        fields.email = cache.get("email");
        fields.code = host.credentials().code?.trim();
        if (!fields.email || !/^\d{6}$/.test(fields.code)) return fail("Enter the six-digit code.");
      }
      if (op === "handle") {
        fields.handle = host.credentials().handle?.trim().replace(/^@/, "").toLowerCase();
        if (!fields.handle) return fail("Pick a handle to continue.");
      }
      const signed = await host.account(op.replace(/^connect-/, ""), boot.hubOrigin, fields);
      if (!signed.ok) {
        if (signed.error === "cancelled") return "welcome";
        if (signed.error === "taken") return fail("This handle is taken.");
        if (signed.error === "invalid_code") return fail("That code didn't work. Try again.");
        return fail("Couldn't sign in. Try again.");
      }
      if (!signed.handle) return "handle";
      const pending = await p.request("/onboarding/hub-link", "POST");
      const approved = await host.account("approve", boot.hubOrigin, { code: pending.code });
      if (!approved.ok) {
        await p.request("/onboarding/hub-link", "DELETE").catch(() => {});
        return fail("Couldn't link this account. Try again.");
      }
      const current = await p.request("/onboarding/hub-link");
      if (current.state !== "linked") return fail("Couldn't confirm the account. Try again.");
      cache.set("handle", current.handle);
      return line("linked", current.handle, current.handle);
    }
    throw Error("Setup is unavailable.");
  });
})();
