export const MORE_TAB = "more";

export interface TabEntry {
  to: string;
  key: string;
  index: number;
}

type Visit = { tab: string; stack: readonly TabEntry[] };

/** The tab whose first page this is. Other pages stay in the tab that opened them. */
export function tabRootOf(pathname: string): string | null {
  if (/^\/(discover\/(explore|releases|trending))?$/.test(pathname)) return "/";
  if (pathname === "/favorites") return "/favorites";
  if (pathname === "/library/playlists") return "/library/playlists";
  if (/^\/library(\/[^/]+)?$/.test(pathname)) return "/library";
  if (/^\/(shows(\/[^/]+)?|flows)$/.test(pathname)) return MORE_TAB;
  return null;
}

/** Where a page opened from a link outside the app goes back to. */
export function parentOf(pathname: string) {
  const parents = ["/library/playlists", "/library", "/flows", "/discover/explore"];
  return parents.find((parent) => pathname.startsWith(`${parent}/`)) ?? "/";
}

export function createTabStacks() {
  const visits = new Map<string, Visit>();
  const stacks = new Map<string, readonly TabEntry[]>();
  const resumed = new Map<string, string>();
  let current = "/";
  let pending: { to: string; tab: string; parents: readonly TabEntry[]; key: string } | null = null;

  const resolve = (entry: TabEntry, pathname: string, action: string): Visit => {
    const request = pending;
    pending = null;
    if (request?.to === entry.to) {
      resumed.set(entry.key, request.key);
      return { tab: request.tab, stack: [...request.parents, entry] };
    }
    if (!visits.size) current = tabRootOf(parentOf(pathname)) ?? current;
    const root = tabRootOf(pathname);
    if (root) return { tab: root, stack: [entry] };
    const stack = stacks.get(current) ?? [];
    return { tab: current, stack: [...(action === "REPLACE" ? stack.slice(0, -1) : stack), entry] };
  };

  const resume = (tab: string, stack: readonly TabEntry[]) => {
    const target = stack.at(-1);
    if (!target) return null;
    pending = { to: target.to, tab, parents: stack.slice(0, -1), key: target.key };
    return target;
  };

  return {
    visit(entry: TabEntry, pathname: string, action: string) {
      const visit = visits.get(entry.key) ?? resolve(entry, pathname, action);
      visits.set(entry.key, visit);
      stacks.set(visit.tab, visit.stack);
      current = visit.tab;
      return current;
    },
    /** Where a tab was left, or null when it has not been opened. */
    select: (tab: string) => resume(tab, stacks.get(tab) ?? []),
    /** The first page of the current tab, or null when already there. */
    popToRoot() {
      const stack = stacks.get(current) ?? [];
      return stack.length > 1 ? resume(current, stack.slice(0, 1)) : null;
    },
    back() {
      const stack = stacks.get(current) ?? [];
      return stack.length > 1 ? resume(current, stack.slice(0, -1)) : null;
    },
    /** The visit that going back would return to. */
    previousKey: () => stacks.get(current)?.at(-2)?.key,
    /** The earlier visit this one picks up from, so its scroll position can be reused. */
    resumedFrom: (key: string) => resumed.get(key),
  };
}

export const tabStacks = createTabStacks();
