// This file contains code derived from EternalJukebox (https://github.com/UnderMybrella/EternalJukebox/).
// Copyright 2021 UnderMybrella
// See the LICENSE file for the full MIT license terms.

import type { Analysis, Interval, LinkedAnalysis, Quantum, Segment } from "./types.ts";

function link<T extends Interval>(input: T[]) {
  const quanta = input.map((q, which): T & Quantum => ({
    ...q,
    which,
    prev: null,
    next: null,
    overlappingSegments: [],
  }));
  for (const [i, q] of quanta.entries()) {
    q.prev = quanta[i - 1] ?? null;
    q.next = quanta[i + 1] ?? null;
  }
  return quanta;
}

export default function remixTrack(data: Analysis) {
  const trackAnalysis: LinkedAnalysis = {
    sections: link(data.sections),
    bars: link(data.bars),
    beats: link(data.beats).map((q) =>
      Object.assign(q, { reach: 0, neighbors: [], all_neighbors: [] }),
    ),
    tatums: link(data.tatums),
    segments: link(data.segments),
  };
  connectQuanta(trackAnalysis, "sections", "bars");
  connectQuanta(trackAnalysis, "bars", "beats");
  connectQuanta(trackAnalysis, "beats", "tatums");
  connectQuanta(trackAnalysis, "tatums", "segments");

  connectFirstOverlappingSegment(trackAnalysis, "bars");
  connectFirstOverlappingSegment(trackAnalysis, "beats");
  connectFirstOverlappingSegment(trackAnalysis, "tatums");

  connectAllOverlappingSegments(trackAnalysis, "bars");
  connectAllOverlappingSegments(trackAnalysis, "beats");
  connectAllOverlappingSegments(trackAnalysis, "tatums");

  filterSegments(trackAnalysis);
  return { analysis: trackAnalysis };
}

function filterSegments(trackAnalysis: LinkedAnalysis) {
  const threshold = 0.3;
  const fsegs: LinkedAnalysis["segments"] = [];
  for (const seg of trackAnalysis.segments) {
    const last = fsegs.at(-1);
    if (last && isSimilar(seg, last) && seg.confidence < threshold) {
      last.duration += seg.duration;
    } else {
      fsegs.push(seg);
    }
  }
  trackAnalysis.fsegments = fsegs;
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

function connectQuanta(
  trackAnalysis: LinkedAnalysis,
  parent: keyof Analysis,
  child: keyof Analysis,
) {
  let last = 0;
  const qparents = trackAnalysis[parent];
  const qchildren = trackAnalysis[child];

  for (const qparent of qparents) {
    qparent.children = [];

    for (let j = last; j < qchildren.length; j++) {
      const qchild = qchildren[j];
      if (!qchild) break;
      if (qchild.start >= qparent.start && qchild.start < qparent.start + qparent.duration) {
        qchild.parent = qparent;
        qchild.indexInParent = qparent.children.length;
        qparent.children.push(qchild);
        last = j;
      } else if (qchild.start > qparent.start) {
        break;
      }
    }
  }
}

// connects a quanta with the first overlapping segment
function connectFirstOverlappingSegment(
  trackAnalysis: LinkedAnalysis,
  quanta_name: keyof Analysis,
) {
  let last = 0;
  const quanta = trackAnalysis[quanta_name];
  const segs = trackAnalysis.segments;

  for (const q of quanta) {
    for (let j = last; j < segs.length; j++) {
      const qseg = segs[j];
      if (!qseg) break;
      if (qseg.start >= q.start) {
        q.oseg = qseg;
        last = j;
        break;
      }
    }
  }
}

function connectAllOverlappingSegments(trackAnalysis: LinkedAnalysis, quanta_name: keyof Analysis) {
  let last = 0;
  const quanta = trackAnalysis[quanta_name];
  const segs = trackAnalysis.segments;

  for (const q of quanta) {
    q.overlappingSegments = [];

    for (let j = last; j < segs.length; j++) {
      const qseg = segs[j];
      if (!qseg) break;
      // seg starts before quantum so no
      if (qseg.start + qseg.duration < q.start) {
        continue;
      }
      // seg starts after quantum so no
      if (qseg.start > q.start + q.duration) {
        break;
      }
      last = j;
      q.overlappingSegments.push(qseg);
    }
  }
}
