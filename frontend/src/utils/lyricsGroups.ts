export interface LyricWord {
  start: number;
  end?: number;
  value: string;
}

export interface LyricLine {
  start?: number;
  value: string;
  words?: LyricWord[];
}

interface LyricGroup {
  start?: number;
  value: string;
  words?: LyricWord[];
  secondary: string[];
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
      secondary: [],
    });
  }
  return groups;
}
