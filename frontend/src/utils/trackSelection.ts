export type TrackSelectionState = { keys: ReadonlySet<string>; anchor: string | null };

export const NO_TRACKS_SELECTED: TrackSelectionState = { keys: new Set(), anchor: null };

export function selectTracks(
  state: TrackSelectionState,
  order: readonly string[],
  key: string,
  { toggle = false, range = false }: { toggle?: boolean; range?: boolean } = {},
): TrackSelectionState {
  const to = order.indexOf(key);
  if (to < 0) return state;
  if (range) {
    const from = state.anchor === null ? -1 : order.indexOf(state.anchor);
    const start = from < 0 ? to : from;
    const span = order.slice(Math.min(start, to), Math.max(start, to) + 1);
    return {
      keys: new Set(toggle ? [...state.keys, ...span] : span),
      anchor: from < 0 ? key : state.anchor,
    };
  }
  if (toggle) {
    const keys = new Set(state.keys);
    if (keys.has(key)) keys.delete(key);
    else keys.add(key);
    return { keys, anchor: key };
  }
  return { keys: new Set([key]), anchor: key };
}
