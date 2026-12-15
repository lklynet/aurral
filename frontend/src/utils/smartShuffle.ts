import { parseResponse, type InferResponseType } from "hono/client";
import { libraryRadioClient } from "./api/clients/libraryRadio.ts";
import { normalizeStreamQueueTrack, type QueueEntry, type QueueTrack } from "./audioQueue.ts";

type Station = InferResponseType<(typeof libraryRadioClient)["smart-shuffle"]["$get"], 200>;
type Link = Station["links"][number];

const preferred = (link: Link) => link.score >= 0.76;

function preferredLinks(links: Link[]) {
  const stronger = links.filter(preferred);
  return stronger.length ? stronger : links;
}

export function createShuffleSession(station: Station) {
  const tracks = new Map(station.tracks.map((t) => [t.libraryTrackId, t]));
  const visits = new Map<Link, number>();
  const recent: number[] = [];
  const passages = new Map<string, { cues: Link[]; start: number; next: string }>();
  const openings = preferredLinks(station.links);
  let link = openings[Math.floor(Math.random() * openings.length)];
  let start = Math.max(0, (link?.exit ?? 0) - 55);
  const id = crypto.randomUUID();
  let serial = 0;

  function choose(previous: Link) {
    const options = preferredLinks(previous.next.flatMap((i) => station.links[i] ?? []));
    const choices = options.map((option) => {
      const length = option.exit - previous.enter;
      const weight =
        (option.score ** 5 *
          Math.min(1, length / 45) *
          (recent.includes(option.target) ? 0.05 : 1)) /
        (1 + (visits.get(option) ?? 0));
      return { option, weight };
    });
    let draw = Math.random() * choices.reduce((sum, c) => sum + c.weight, 0);
    return choices.find((c) => (draw -= c.weight) <= 0)?.option ?? options[0];
  }

  async function refresh() {
    const planned = link;
    if (!planned) return;
    const query = { trackId: String(planned.source) };
    const latest = await parseResponse(libraryRadioClient["smart-shuffle"].$get({ query }));
    if (planned !== link) return;
    const continuation = latest.links.find(
      (l) =>
        l.source === planned.source &&
        l.target === planned.target &&
        l.exit === planned.exit &&
        l.enter === planned.enter,
    );
    if (!continuation) return;
    tracks.clear();
    for (const t of latest.tracks) tracks.set(t.libraryTrackId, t);
    visits.clear();
    station = latest;
    link = continuation;
  }

  function take(count: number) {
    const queue: QueueTrack[] = [];
    while (link && queue.length < count) {
      const track = tracks.get(link.source);
      if (!track) break;
      const entryId = id + "-" + serial++;
      queue.push({ ...normalizeStreamQueueTrack(track), entryId });
      visits.set(link, (visits.get(link) ?? 0) + 1);
      recent.push(link.source);
      if (recent.length > 6) recent.shift();
      const current = link;
      link = choose(current);
      const continuation = link ? station.links.indexOf(link) : -1;
      const later = station.links
        .filter(
          (other) =>
            other.source === current.source &&
            other.target === current.target &&
            other.exit > current.exit &&
            other.next.includes(continuation),
        )
        .sort((a, b) => Number(preferred(b)) - Number(preferred(a)) || a.exit - b.exit);
      passages.set(entryId, { cues: [current, ...later], start, next: id + "-" + serial });
      passages.delete(id + "-" + (serial - 60));
      start = current.enter;
    }
    if (serial > count && (station.remaining || station.tracks.length >= 40))
      void refresh().catch(() => {});
    return queue;
  }
  return {
    source: { type: "smart-shuffle", id, label: "Smart Shuffle" },
    take,
    startAt: (entryId: string) => passages.get(entryId)?.start ?? 0,
    transition(current: QueueEntry | undefined, next: QueueEntry | undefined) {
      const passage = current && passages.get(current.entryId);
      if (!passage || !next?.src || passage.next !== next.entryId) return null;
      return { cues: passage.cues, src: next.src };
    },
  };
}

export type ShuffleSession = ReturnType<typeof createShuffleSession>;
export type Transition = NonNullable<ReturnType<ShuffleSession["transition"]>>;
