export interface Interval {
  start: number;
  duration: number;
}

export interface Segment extends Interval {
  confidence: number;
  loudness_start: number;
  loudness_max: number;
  timbre: number[];
  pitches: number[];
}

export interface Analysis {
  sections: Interval[];
  bars: Interval[];
  beats: Interval[];
  tatums: Interval[];
  segments: Segment[];
}

export interface Edge {
  id: number;
  src: Beat;
  dest: Beat;
  distance: number;
}

export interface Quantum extends Interval {
  which: number;
  prev: Quantum | null;
  next: Quantum | null;
  parent?: Quantum;
  indexInParent?: number;
  children?: Quantum[];
  overlappingSegments: LinkedSegment[];
  oseg?: LinkedSegment;
}

export interface Beat extends Quantum {
  reach: number;
  neighbors: Edge[];
  all_neighbors: Edge[];
}

export type LinkedSegment = Quantum & Segment;

export interface LinkedAnalysis {
  sections: Quantum[];
  bars: Quantum[];
  beats: Beat[];
  tatums: Quantum[];
  segments: LinkedSegment[];
  fsegments?: LinkedSegment[];
}
