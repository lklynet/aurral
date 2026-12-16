import type { Beat, Edge, LinkedAnalysis, Segment } from "./types.ts";
export default function calculateNearestNeighbors(track: { analysis: LinkedAnalysis }) {
  const maxBranches = 4;
  const maxBranchThreshold = 80; // max allowed distance threshold
  let nextEdgeId = 0;

  function dynamicCalculateNearestNeighbors(type: "beats") {
    let threshold = 10;
    const targetBranchCount = track.analysis[type].length / 6;

    precalculateNearestNeighbors(type, maxBranches, maxBranchThreshold);

    for (; threshold < maxBranchThreshold; threshold += 5) {
      const count = collectNearestNeighbors(type, threshold);
      if (count >= targetBranchCount) {
        break;
      }
    }
    const lastBranchPoint = postProcessNearestNeighbors(type, threshold);
    return { lastBranchPoint };
  }

  function precalculateNearestNeighbors(type: "beats", maxNeighbors: number, maxThreshold: number) {
    for (const q1 of track.analysis[type]) {
      calculateNearestNeighborsForQuantum(type, maxNeighbors, maxThreshold, q1);
    }
  }

  function calculateNearestNeighborsForQuantum(
    type: "beats",
    maxNeighbors: number,
    maxThreshold: number,
    q1: Beat,
  ) {
    const edges: Edge[] = [];
    let id = 0;
    for (const [i, q2] of track.analysis[type].entries()) {
      if (i === q1.which || q1.indexInParent !== q2.indexInParent) {
        continue;
      }

      let sum = 0;
      for (const [j, seg1] of q1.overlappingSegments.entries()) {
        const seg2 = q2.overlappingSegments[j];
        const distance = !seg2 || seg1.which === seg2.which ? 100 : get_seg_distances(seg1, seg2);
        sum += distance;
      }
      const totalDistance = sum / q1.overlappingSegments.length;
      if (totalDistance < maxThreshold) {
        const edge = {
          id: id,
          src: q1,
          dest: q2,
          distance: totalDistance,
        };
        edges.push(edge);
        id++;
      }
    }

    edges.sort((a, b) => a.distance - b.distance);
    q1.all_neighbors = edges.slice(0, maxNeighbors);
    for (const edge of q1.all_neighbors) edge.id = nextEdgeId++;
  }

  const timbreWeight = 1;
  const pitchWeight = 10;
  const loudStartWeight = 1;
  const loudMaxWeight = 1;
  const durationWeight = 100;
  const confidenceWeight = 1;

  function get_seg_distances(seg1: Segment, seg2: Segment) {
    const timbre = euclideanDistance(seg1.timbre, seg2.timbre);
    const pitch = euclideanDistance(seg1.pitches, seg2.pitches);
    const sloudStart = Math.abs(seg1.loudness_start - seg2.loudness_start);
    const sloudMax = Math.abs(seg1.loudness_max - seg2.loudness_max);
    const duration = Math.abs(seg1.duration - seg2.duration);
    const confidence = Math.abs(seg1.confidence - seg2.confidence);
    const distance =
      timbre * timbreWeight +
      pitch * pitchWeight +
      sloudStart * loudStartWeight +
      sloudMax * loudMaxWeight +
      duration * durationWeight +
      confidence * confidenceWeight;
    return distance;
  }

  function euclideanDistance(v1: number[], v2: number[]) {
    let sum = 0;

    for (let i = 0; i < v1.length; i++) {
      const delta = (v2[i] ?? NaN) - (v1[i] ?? NaN);
      sum += delta * delta;
    }
    return Math.sqrt(sum);
  }

  function collectNearestNeighbors(type: "beats", maxThreshold: number) {
    let branchingCount = 0;
    for (const q1 of track.analysis[type]) {
      q1.neighbors = extractNearestNeighbors(q1, maxThreshold);
      if (q1.neighbors.length > 0) {
        branchingCount += 1;
      }
    }
    return branchingCount;
  }

  function extractNearestNeighbors(q: Beat, maxThreshold: number) {
    return q.all_neighbors.filter((neighbor) => neighbor.distance <= maxThreshold);
  }

  function postProcessNearestNeighbors(type: "beats", threshold: number) {
    if (longestBackwardBranch(type) < 50) {
      insertBestBackwardBranch(type, threshold, 65);
    } else {
      insertBestBackwardBranch(type, threshold, 55);
    }
    calculateReachability(type);
    const lastBranchPoint = findBestLastBeat(type);
    filterOutBadBranches(type, lastBranchPoint);
    return lastBranchPoint;
  }

  function longestBackwardBranch(type: "beats") {
    let longest = 0;
    const quanta = track.analysis[type];
    for (const [i, q] of quanta.entries()) {
      for (const neighbor of q.neighbors) {
        const which = neighbor.dest.which;
        const delta = i - which;
        if (delta > longest) {
          longest = delta;
        }
      }
    }
    const lbb = (longest * 100) / quanta.length;
    return lbb;
  }

  function insertBestBackwardBranch(type: "beats", threshold: number, maxThreshold: number) {
    const branches: [number, number, number, Beat, Edge][] = [];
    const quanta = track.analysis[type];
    for (const [i, q] of quanta.entries()) {
      for (const neighbor of q.all_neighbors) {
        const which = neighbor.dest.which;
        const thresh = neighbor.distance;
        const delta = i - which;
        if (delta > 0 && thresh < maxThreshold) {
          const percent = (delta * 100) / quanta.length;
          branches.push([percent, i, which, q, neighbor]);
        }
      }
    }

    branches.sort(function (a, b) {
      return a[0] - b[0];
    });
    branches.reverse();
    const best = branches[0];
    if (!best) return;
    const bestQ = best[3];
    const bestNeighbor = best[4];
    const bestThreshold = bestNeighbor.distance;
    if (bestThreshold > threshold) {
      bestQ.neighbors.push(bestNeighbor);
    }
  }

  function calculateReachability(type: "beats") {
    const maxIter = 1000;

    const quanta = track.analysis[type];

    for (const q of quanta) {
      q.reach = quanta.length - q.which;
    }

    for (let iter = 0; iter < maxIter; iter++) {
      let changeCount = 0;
      for (const [qi, q] of quanta.entries()) {
        let changed = false;

        for (const { dest: q2 } of q.neighbors) {
          if (q2.reach > q.reach) {
            q.reach = q2.reach;
            changed = true;
          }
        }

        const q2 = quanta[qi + 1];
        if (q2) {
          if (q2.reach > q.reach) {
            q.reach = q2.reach;
            changed = true;
          }
        }

        if (!changed) continue;
        changeCount++;
        for (let j = 0; j < q.which; j++) {
          const earlier = quanta[j];
          if (earlier) earlier.reach = Math.max(earlier.reach, q.reach);
        }
      }
      if (changeCount == 0) {
        break;
      }
    }
  }

  function findBestLastBeat(type: "beats") {
    const reachThreshold = 50;
    const quanta = track.analysis[type];
    let longest = 0;
    let longestReach = 0;
    for (let i = quanta.length - 1; i >= 0; i--) {
      const q = quanta[i];
      if (!q) continue;

      const distanceToEnd = quanta.length - i;

      const reach = ((q.reach - distanceToEnd) * 100) / quanta.length;

      if (reach > longestReach && q.neighbors.length > 0) {
        longestReach = reach;
        longest = i;
        if (reach >= reachThreshold) {
          break;
        }
      }
    }

    return longest;
  }

  function filterOutBadBranches(type: "beats", lastIndex: number) {
    const quanta = track.analysis[type];
    for (let i = 0; i < lastIndex; i++) {
      const q = quanta[i];
      if (!q) continue;
      const newList = [];
      for (const neighbor of q.neighbors) {
        if (neighbor.dest.which < lastIndex) {
          newList.push(neighbor);
        }
      }
      q.neighbors = newList;
    }
  }

  return dynamicCalculateNearestNeighbors("beats");
}
