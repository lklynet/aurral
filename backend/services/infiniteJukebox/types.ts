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
  bars: Interval[];
  beats: Interval[];
  segments: Segment[];
}

export interface Edge {
  dest: Beat;
  distance: number;
}

export interface LinkedSegment extends Segment {
  which: number;
}

export interface Beat extends Interval {
  which: number;
  indexInParent?: number;
  overlappingSegments: LinkedSegment[];
  reach: number;
  neighbors: Edge[];
  all_neighbors: Edge[];
}

export interface LinkedAnalysis {
  beats: Beat[];
}
