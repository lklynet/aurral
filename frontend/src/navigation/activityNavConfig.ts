export const activityViews = ["queue", "review", "history", "missing", "upgrades"] as const;
export type ActivityView = (typeof activityViews)[number];

export const activityPath = (view: ActivityView) => "/activity/" + view;

export function activityView(path: string, search: string): ActivityView {
  const params = new URLSearchParams(search);
  if (path === "/activity/missing" && params.get("tab") === "cutoff") return "upgrades";
  if (params.get("status") === "review") return "review";
  return activityViews.find((view) => path === activityPath(view)) ?? "queue";
}

export const reviewPath = (track: string | null | undefined) =>
  activityPath("review") + (track ? "?" + new URLSearchParams({ track }).toString() : "");

export const reviewTrack = (view: string, search: string) =>
  (view === "review" && new URLSearchParams(search).get("track")?.slice(0, 200)) || "";

export function activitySearch(search: string, view: "overview" | null) {
  const params = new URLSearchParams(search);
  if (view) params.set("activity", view);
  else params.delete("activity");
  return params.toString();
}
