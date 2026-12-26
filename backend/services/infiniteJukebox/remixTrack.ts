// This file contains code derived from EternalJukebox (https://github.com/UnderMybrella/EternalJukebox/).
// Copyright 2021 UnderMybrella
// See the LICENSE file for the full MIT license terms.

import type { Analysis, Beat, Interval, LinkedSegment, Segment } from "./types.ts";

export default function remixTrack(data: Analysis) {
  const beats = data.beats.map((beat, which): Beat => ({
    ...beat,
    which,
    overlappingSegments: [],
    reach: 0,
    neighbors: [],
    all_neighbors: [],
  }));
  const segments = data.segments.map((segment, which) => ({ ...segment, which }));

  indexBeatsInBars(data.bars, beats);
  connectOverlappingSegments(beats, segments);
  // Neighbors score the adjusted durations using the overlaps from the original grid.
  adjustSegmentDurations(segments);
  return { analysis: { beats } };
}

function adjustSegmentDurations(segments: Segment[]) {
  const threshold = 0.3;
  let last: Segment | undefined;
  for (const seg of segments) {
    if (last && isSimilar(seg, last) && seg.confidence < threshold) {
      last.duration += seg.duration;
    } else {
      last = seg;
    }
  }
}

function isSimilar(seg1: Segment, seg2: Segment) {
  const threshold = 1;
  const distance = timbral_distance(seg1, seg2);
  return distance < threshold;
}

function timbral_distance(s1: Segment, s2: Segment) {
  return euclidean_distance(s1.timbre, s2.timbre);
}

function euclidean_distance(v1: number[], v2: number[]) {
  let sum = 0;
  for (let i = 0; i < v1.length; i++) {
    const delta = (v2[i] ?? NaN) - (v1[i] ?? NaN);
    sum += delta * delta;
  }
  return Math.sqrt(sum);
}

function indexBeatsInBars(bars: Interval[], beats: Beat[]) {
  let last = 0;
  for (const bar of bars) {
    let index = 0;
    for (let j = last; j < beats.length; j++) {
      const beat = beats[j];
      if (!beat) break;
      if (beat.start >= bar.start && beat.start < bar.start + bar.duration) {
        beat.indexInParent = index++;
        last = j;
      } else if (beat.start > bar.start) {
        break;
      }
    }
  }
}

function connectOverlappingSegments(beats: Beat[], segments: LinkedSegment[]) {
  let last = 0;
  for (const beat of beats) {
    for (let j = last; j < segments.length; j++) {
      const segment = segments[j];
      if (!segment) break;
      // Segments that just touch a beat boundary count as overlaps.
      if (segment.start + segment.duration < beat.start) continue;
      if (segment.start > beat.start + beat.duration) break;
      last = j;
      beat.overlappingSegments.push(segment);
    }
  }
}
