export interface LyricLine {
  start?: number;
  value: string;
}

export interface LyricGroup {
  start?: number;
  value: string;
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
      } else {
        previous.secondary.push(line.value);
      }
      continue;
    }
    groups.push({ start: line.start, value: line.value, secondary: [] });
  }
  return groups;
}
