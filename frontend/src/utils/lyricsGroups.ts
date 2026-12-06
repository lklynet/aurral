export interface LyricWord {
  start: number;
  end?: number;
  value: string;
}

// v1 is the lead singer (left), v2 a second singer (right), v1000 everyone (centered).
export type LyricAgent = "v1" | "v2" | "v1000";

export interface LyricLine {
  start?: number;
  value: string;
  words?: LyricWord[];
  agent?: LyricAgent;
}

interface LyricGroup {
  start?: number;
  value: string;
  words?: LyricWord[];
  agent?: LyricAgent;
  secondary: string[];
}

// A letter is a duet when any line is sung by v2 or v1000; only then do lines take sides.
export function isDuetLyrics(lines: readonly { agent?: LyricAgent }[]): boolean {
  return lines.some((line) => line.agent === "v2" || line.agent === "v1000");
}

export function groupLyricLines(lines: readonly LyricLine[], synced: boolean): LyricGroup[] {
  if (!synced) {
    return lines.map((line) => ({ start: line.start, value: line.value, secondary: [] }));
  }

  const groups: LyricGroup[] = [];
  for (const line of lines) {
    const previous = groups.at(-1);
    if (previous && typeof line.start === "number" && previous.start === line.start) {
      const text = line.value.trim();
      if (!text) continue;
      if (!previous.value.trim()) {
        previous.value = line.value;
        if (line.agent) previous.agent = line.agent;
        else delete previous.agent;
        if (line.words?.length) previous.words = line.words;
      } else {
        previous.secondary.push(line.value);
      }
      continue;
    }
    groups.push({
      start: line.start,
      value: line.value,
      ...(line.words?.length && { words: line.words }),
      ...(line.agent && { agent: line.agent }),
      secondary: [],
    });
  }
  return groups;
}
