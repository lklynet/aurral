(() => {
  const { register } = globalThis.AurralClient;
  const date = (value) => (value ? new Date(value).toLocaleString() : "Never");
  const count = (n, word) => n + " " + word + (n === 1 ? "" : "s");
  const bytes = (value) => {
    if (!Number.isFinite(value)) return "Unknown";
    let n = value,
      i = 0;
    while (n >= 1024 && i < 4) {
      n /= 1024;
      i++;
    }
    return n.toFixed(i ? 1 : 0) + " " + ["B", "KB", "MB", "GB", "TB"][i];
  };
  async function transfer(p, path, filename) {
    let result = await p.host.transfer(path, filename);
    if ((result === 401 || result === 403) && path === "/backup") {
      const auth = await p.host.secure(
        "Confirm your password",
        [{ name: "currentPassword", label: "Current password", autocomplete: "current-password" }],
        "Continue",
      );
      if (!auth) return;
      const response = await p.request("/auth/reauth", "POST", auth);
      if (response.token) p.host.replaceSession(response.token);
      result = await p.host.transfer(path, filename);
    }
    if (result === -1) return;
    if (!(result >= 200 && result < 300)) throw Error("Couldn’t transfer the file. Try again.");
    return {
      preserve: true,
      notice: filename
        ? "Download started."
        : "Restore accepted. Sign in again after the server restarts.",
    };
  }
  async function logs(p) {
    const { cache, button, group, info, request, input, select, toggle } = p;
    const state = cache.get("logs") || { level: "All", query: "", category: "", limit: 30 };
    const params = ["limit=" + state.limit];
    if (state.level !== "All") params.push("level=" + state.level.toLowerCase());
    if (state.query) params.push("q=" + encodeURIComponent(state.query));
    if (state.category) params.push("cat=" + encodeURIComponent(state.category));
    const [{ problems, debug, freshSince }, { entries }] = await Promise.all([
      request("/logs/problems"),
      request("/logs?" + params.join("&")),
    ]);
    group("Logs");
    button("", "Export logs", () => transfer(p, "/logs/export", "aurral-logs.txt"));
    toggle("Debug logging", "", debug, async (enabled) => {
      await request("/logs/debug", "PUT", { enabled });
    });
    button(
      "Problems",
      freshSince ? "Show all" : "Start fresh",
      async () => {
        await request("/logs/fresh", freshSince ? "DELETE" : "POST");
      },
      count(problems.length, "problem"),
    );
    for (const issue of problems.slice(0, 20))
      info(issue.cat, count(issue.count, "event"), issue.msg);
    group("Entries");
    input("Search", "q", state.query);
    input("Category", "cat", state.category);
    select("Level", "level", state.level, ["All", "Debug", "Info", "Warn", "Error"]);
    button("", "Search logs", ({ fields }) => {
      cache.set("logs", {
        query: fields.q.trim(),
        category: fields.cat.trim(),
        level: fields.level,
        limit: 30,
      });
    });
    if (!entries.length) info("No matching entries");
    for (const entry of entries) info(entry.level + " · " + entry.cat, date(entry.ts), entry.msg);
    if (entries.length >= state.limit && state.limit < 300)
      button("", "Show more", () => {
        cache.set("logs", { ...state, limit: state.limit + 30 });
      });
    return "Logs";
  }
  async function storage(p) {
    const [health, data] = await Promise.all([
      p.request("/health"),
      p.request("/settings/storage-health"),
    ]);
    p.group("Storage checks");
    p.button(
      "Last checked",
      "Run checks",
      async () => {
        await p.request("/settings/storage-health/check", "POST");
      },
      date(data.checkedAt),
    );
    for (const check of data.sections) {
      p.group(check.title);
      p.info("Status", check.status, check.skipReason);
      for (const step of check.steps) p.info(step.label, step.status, step.message);
    }
    p.group("Disk space");
    for (const disk of health.system.diskSpace)
      p.info(
        disk.role,
        disk.available ? Math.round(disk.usedPercent) + "% used" : "Unavailable",
        disk.location,
      );
    return "Storage";
  }
  async function tasks(p) {
    const { summary, scheduled, workers, queue } = await p.request("/settings/tasks");
    p.group("Tasks");
    p.button(
      summary.healthy ? "Healthy" : "Needs attention",
      "Refresh",
      () => {},
      summary.activeCount +
        " active · " +
        summary.staleCount +
        " stale · " +
        summary.failedCount +
        " failed",
    );
    if (summary.staleCount)
      p.button(
        "",
        "Clear stale tasks",
        async () => {
          await p.request("/settings/tasks/clear-stale", "POST");
        },
        "",
        "Clear stale tasks?",
      );
    const current = p.cache.get("tasks") || "Scheduled";
    p.choice("Show", current, ["Scheduled", "Workers", "Queue"], (label) => {
      p.cache.set("tasks", label);
    });
    p.group(current);
    if (current === "Scheduled")
      for (const task of scheduled)
        p.info(
          task.name,
          task.interval || task.lastStatus,
          task.description + " · Next " + date(task.nextExecutionAt),
        );
    if (current === "Workers")
      for (const w of workers)
        p.info(
          w.name || w.queueLabel,
          w.status,
          w.queued + " queued · " + w.processing + " in progress · " + w.failed + " failed",
        );
    if (current === "Queue")
      for (const job of queue)
        p.info(
          job.name,
          job.status,
          job.description + " · " + date(job.queuedAt) + (job.error ? " · " + job.error : ""),
        );
    return "Tasks";
  }
  register("system", async (p) => {
    if (p.item === "logs") return logs(p);
    if (p.item === "tasks") return tasks(p);
    if (p.item === "storage") return storage(p);
    const { group, info, link, request, button } = p;
    const [settings, health, taskState, storageState, issues, donor] = await Promise.all([
      request("/settings"),
      request("/health"),
      request("/settings/tasks"),
      request("/settings/storage-health"),
      request("/logs/problems"),
      p.has("supporterKeys") ? request("/settings/supporter") : null,
    ]);
    group();
    link(
      "Storage",
      "system/storage",
      storageState.ok == null ? "Not checked" : storageState.ok ? "Healthy" : "Needs attention",
    );
    link("Tasks", "system/tasks", taskState.summary.healthy ? "Healthy" : "Needs attention");
    link(
      "Logs",
      "system/logs",
      issues.problems.length ? count(issues.problems.length, "problem") : "No problems",
    );
    group("General");
    const formats = {
      browser: "Browser default",
      "day-first": "14:30 09/08/2026",
      "year-first": "2026/08/09 14:30",
    };
    p.choice(
      "Date and time format",
      formats[settings.dateTimeFormat],
      Object.values(formats),
      (label) => p.save({ dateTimeFormat: Object.keys(formats).find((k) => formats[k] === label) }),
      "Applies to all users.",
    );
    globalThis.AurralKeyRow(p, "/auth/api-key");
    group("Cache");
    const d = health.discovery;
    info("Discovery refresh", d.isUpdating ? "Refreshing" : date(d.lastUpdated));
    info(
      "Cached data",
      bytes(d.nativeImageCacheSizeBytes) + ", " + count(d.artworkLinkCount, "link"),
      "Artwork, metadata, and API responses.",
    );
    if (!d.isUpdating)
      button("", "Refresh discovery", async () => {
        await request("/discover/refresh", "POST");
        return { notice: "Refresh started." };
      });
    button(
      "",
      "Clear cache",
      async () => {
        await request("/discover/clear", "POST");
      },
      "",
      "Clear cached data?",
    );
    group("Backup");
    button(
      "",
      "Download backup",
      () => transfer(p, "/backup", "aurral-backup.zip"),
      "Contains private server data and credentials. Keep this file safe.",
    );
    button(
      "",
      "Restore backup",
      () => transfer(p, "/backup/restore", ""),
      "Replaces server data and restarts Aurral.",
      "Choose a backup to replace the current data?",
    );
    const system = health.system;
    group("About");
    info("Version", system.version || health.appVersion);
    info(
      "Runtime",
      system.nodeVersion,
      system.platform + " · " + system.arch + " · " + system.mode,
    );
    info(
      "Uptime",
      Math.floor(system.uptimeSeconds / 3600) +
        "h " +
        Math.floor((system.uptimeSeconds / 60) % 60) +
        "m",
    );
    info("Database", system.database.label, system.databasePath);
    info("Data directory", "", system.dataDir);
    if (donor) {
      button(
        "Supporter key",
        donor.supporter ? "Remove" : "Enter key",
        async () => {
          const key = donor.supporter
            ? { key: null }
            : await p.host.secure(
                "Supporter key",
                [{ name: "key", label: "Supporter key" }],
                "Apply",
              );
          if (key) await request("/settings/supporter", "PUT", key);
        },
        "",
        donor.supporter ? "Remove the supporter key?" : "",
      );
    }
    return "System";
  });
})();
