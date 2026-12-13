export const activityViews = ["overview", "recent", "review", "missing", "upgrades"] as const;
export type ActivityView = (typeof activityViews)[number];

export function legacyActivityView(path: string, search: string): ActivityView {
  const params = new URLSearchParams(search);
  if (path === "/activity/history") return "recent";
  if (path === "/activity/missing") return params.get("tab") === "cutoff" ? "upgrades" : "missing";
  if (params.get("status") === "review" || path === "/activity/review") return "review";
  return "overview";
}

export function activitySearch(search: string, view: ActivityView | null) {
  const params = new URLSearchParams(search);
  if (view) params.set("activity", view);
  else params.delete("activity");
  return params.toString();
}
