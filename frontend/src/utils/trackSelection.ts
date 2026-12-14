export type TrackSelectionState = {
  keys: ReadonlySet<string>;
  anchor: string | null;
  touch?: boolean;
};

export const NO_TRACKS_SELECTED: TrackSelectionState = { keys: new Set(), anchor: null };

export function startTouchSelection(state: TrackSelectionState, key: string): TrackSelectionState {
  return state.keys.has(key)
    ? { ...state, touch: true }
    : { keys: new Set([key]), anchor: key, touch: true };
}

export function selectTracks(
  state: TrackSelectionState,
  order: readonly string[],
  key: string,
  { toggle, range, touch }: { toggle?: boolean; range?: boolean; touch?: boolean } = {},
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
  if (toggle || touch) {
    const keys = new Set(state.keys);
    if (keys.has(key)) keys.delete(key);
    else keys.add(key);
    return { keys, anchor: key, touch };
  }
  return { keys: new Set([key]), anchor: key };
}
