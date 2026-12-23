import type { Rectangle } from "electron";

export function trayBounds(anchor: Rectangle, area: Rectangle, contentHeight: number) {
  const gap = 6;
  const width = Math.min(360, area.width - 2 * gap);
  const height = Math.min(Math.ceil(contentHeight), area.height - 2 * gap);
  const center = anchor.x + anchor.width / 2;
  const below = anchor.y + anchor.height / 2 < area.y + area.height / 2;
  const top = below ? anchor.y + anchor.height + gap : anchor.y - height - gap;
  return {
    width,
    height,
    x: Math.max(
      area.x + gap,
      Math.min(Math.round(center - width / 2), area.x + area.width - width - gap),
    ),
    y: Math.max(area.y + gap, Math.min(top, area.y + area.height - height - gap)),
  };
}
