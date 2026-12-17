import "./ProfileTelemetry.css";
import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { Link } from "react-router";
import ArtworkImage from "../components/ArtworkImage";
import { User } from "../components/icons";
import { FriendArt, friendArtSrc } from "../components/PlayerFriends";
import Tooltip from "../components/Tooltip";
import { albumPath } from "../../../lib/albumPath.ts";
import { resolveAlbumPath, resolveArtistPath } from "../navigation/resolveLinks.ts";
import { queryKeys } from "../queryClient";
import { peopleClient } from "../utils/api/clients/people.ts";
import {
  computeGenreLift,
  computeObscurityPercentile,
  computeTasteOverlap,
  type GenreArtist,
  type GenreLift,
  type PoolStats,
  type ProfileRange,
} from "../../../lib/profileTelemetry.ts";

type Person = InferResponseType<(typeof peopleClient)[":username"]["$get"], 200>;
type TopPlays = Person["topPlays"];
type Stats = NonNullable<TopPlays["stats"]>;

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const HOUR_MARKS = [0, 6, 12, 18];
const hourName = (hour: number) => `${hour % 12 || 12}${hour < 12 ? "am" : "pm"}`;
const playsLabel = (count: number) => `${count} ${count === 1 ? "play" : "plays"}`;
const searchPath = (query: string) => `/search?${new URLSearchParams({ q: query })}`;

const formatListeners = (value: number) => {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(value);
};

const formatLift = (lift: number) => {
  if (lift >= 10) return `${Math.round(lift)}×`;
  if (lift >= 1) return `${lift.toFixed(1).replace(/\.0$/, "")}×`;
  return `${lift.toFixed(2).replace(/0$/, "")}×`;
};

const formatPct = (rate: number) => `${Math.round(rate * 100)}%`;

function usePoolStats(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.poolStats(),
    queryFn: ({ signal }) =>
      parseResponse(peopleClient["pool-stats"].$get({}, { init: { signal } })),
    enabled,
    staleTime: Infinity,
    retry: false,
  });
}

const RANGES: { id: ProfileRange; label: string }[] = [
  { id: "30d", label: "Last 30 days" },
  { id: "6m", label: "6 months" },
  { id: "all", label: "All time" },
];

export function ProfileRangeTabs({
  value,
  onChange,
}: {
  value: ProfileRange;
  onChange: (next: ProfileRange) => void;
}) {
  return (
    <div className="profile-range-tabs" role="tablist" aria-label="Time range">
      {RANGES.map((item) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          aria-selected={value === item.id}
          className="profile-range-tabs__tab"
          data-active={value === item.id ? "" : undefined}
          onClick={() => onChange(item.id)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

function buildSharedSummary(overlap: NonNullable<ReturnType<typeof computeTasteOverlap>>) {
  return [
    overlap.sharedArtists.length
      ? `${overlap.sharedArtists.length} shared ${overlap.sharedArtists.length === 1 ? "artist" : "artists"}`
      : null,
    overlap.sharedGenres.length
      ? `Both play ${overlap.sharedGenres.slice(0, 2).join(" & ")}`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function OverlapCopy({
  overlap,
}: {
  overlap: NonNullable<ReturnType<typeof computeTasteOverlap>>;
}) {
  const sharedSummary = buildSharedSummary(overlap);
  return (
    <>
      <div className="profile-overlap__lead">
        <strong className="profile-overlap__score">{overlap.matchPct}% taste match</strong>
        {sharedSummary ? <span className="profile-overlap__meta">{sharedSummary}</span> : null}
      </div>
      {overlap.unheardArtists.length ? (
        <div className="profile-overlap__unheard">
          <span>In their rotation: </span>
          {overlap.unheardArtists.map((artist, index) => (
            <span key={artist.name}>
              {index > 0 ? ", " : null}
              <Link
                className="profile-overlap__link"
                to={
                  artist.mbid
                    ? `/artist/${artist.mbid}`
                    : (resolveArtistPath({ name: artist.name }) ?? searchPath(artist.name))
                }
              >
                {artist.name}
              </Link>
            </span>
          ))}
        </div>
      ) : null}
    </>
  );
}

export function ProfileOverlapStrip({
  viewer,
  friend,
  blendAction,
}: {
  viewer: TopPlays | null | undefined;
  friend: TopPlays | null | undefined;
  blendAction?: ReactNode;
}) {
  const overlap = computeTasteOverlap(viewer, friend);
  const hasOverlap = Boolean(
    overlap &&
    (overlap.sharedArtists.length || overlap.sharedGenres.length || overlap.unheardArtists.length),
  );
  if (!hasOverlap && !blendAction) return null;

  return (
    <section className="profile-overlap" aria-label="Taste overlap">
      <div className="profile-overlap__copy">
        {hasOverlap && overlap ? (
          <OverlapCopy overlap={overlap} />
        ) : (
          <div className="profile-overlap__lead">
            <strong className="profile-overlap__score">Blend</strong>
            <span className="profile-overlap__meta">A mix built from both of your libraries</span>
          </div>
        )}
      </div>
      {blendAction ? <div className="profile-overlap__action">{blendAction}</div> : null}
    </section>
  );
}

function resolveGenreArtistPath(artist: GenreArtist) {
  return artist.mbid
    ? `/artist/${artist.mbid}`
    : (resolveArtistPath({ name: artist.name }) ?? searchPath(artist.name));
}

function GenreArtistAvatar({ artist, size }: { artist: GenreArtist; size: "sm" | "xs" }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const src = artist.artworkUrl;
  return (
    <span className={`profile-genres__avatar profile-genres__avatar--${size}`} aria-hidden="true">
      {src && src !== failedSrc ? (
        <ArtworkImage
          src={friendArtSrc(src, 96)}
          thumbnail={false}
          alt=""
          loading="lazy"
          onError={() => setFailedSrc(src)}
        />
      ) : (
        <User aria-hidden="true" />
      )}
    </span>
  );
}

function GenreMetric({ row }: { row: GenreLift }) {
  if (row.lift === null) {
    return (
      <span className="profile-genres__metric">
        <strong>{formatPct(row.userShare)}</strong>
      </span>
    );
  }
  const low = row.lift < 1;
  return (
    <span className="profile-genres__metric" data-low={low ? "" : undefined}>
      <strong>{formatLift(row.lift)}</strong> {low ? "average" : "more"}
    </span>
  );
}

function GenreRow({
  row,
  index,
  maxShare,
  expanded,
}: {
  row: GenreLift;
  index: number;
  maxShare: number;
  expanded: boolean;
}) {
  const youWidth = `${Math.min(100, (row.userShare / maxShare) * 100)}%`;
  const poolLeft =
    row.poolShare !== null ? `${Math.min(98, (row.poolShare / maxShare) * 100)}%` : null;
  const tip =
    row.poolShare !== null && row.lift !== null
      ? `${row.name}: ${formatPct(row.userShare)} of plays vs. ${formatPct(row.poolShare)} average (${formatLift(row.lift)})`
      : `${row.name}: ${formatPct(row.userShare)} of plays`;
  const artists = row.artists ?? [];

  return (
    <div className="profile-genres__item">
      <div className="profile-genres__main">
        <Tooltip placement="top" content={tip}>
          <div className="profile-genres__bar-col">
            <div className="profile-genres__label-row">
              <span className="profile-genres__rank">{index + 1}.</span>
              <span className="profile-genres__name">{row.name}</span>
              <GenreMetric row={row} />
            </div>
            <div className="profile-genres__track">
              <span className="profile-genres__you" style={{ width: youWidth }} />
              {poolLeft ? (
                <span className="profile-genres__pool" style={{ left: poolLeft }} />
              ) : null}
            </div>
          </div>
        </Tooltip>
        {!expanded && row.poolShare !== null && artists.length ? (
          <div className="profile-genres__stack" aria-hidden="true">
            {artists.slice(0, 3).map((artist) => (
              <GenreArtistAvatar key={artist.name} artist={artist} size="sm" />
            ))}
          </div>
        ) : null}
      </div>
      {expanded && artists.length ? (
        <div className="profile-genres__artists">
          {artists.slice(0, 3).map((artist) => (
            <Link
              key={artist.name}
              className="profile-genres__artist-link"
              to={resolveGenreArtistPath(artist)}
            >
              <GenreArtistAvatar artist={artist} size="xs" />
              <span>{artist.name}</span>
            </Link>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function GenreOverIndex({
  genres,
  pool,
  subjectLabel,
}: {
  genres: NonNullable<Stats["genres"]>;
  pool: PoolStats | null;
  subjectLabel: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const rows = computeGenreLift(genres, pool, genres.length);
  if (!rows.length) return null;
  const maxShare = Math.max(0.001, ...rows.flatMap((row) => [row.userShare, row.poolShare ?? 0]));
  const hasPool = rows.some((row) => row.poolShare !== null);
  const canExpand = rows.length > 5 || rows.some((row) => Boolean(row.artists?.length));
  const visible = expanded ? rows : rows.slice(0, 5);
  return (
    <section className="profile-chart" aria-label={hasPool ? "Genre over-index" : "Top genres"}>
      <div className="profile-chart__head">
        <h3>{hasPool ? "Genre over-index" : "Top genres"}</h3>
        <div className="profile-chart__head-right">
          {hasPool ? <span className="profile-chart__sub">vs. average</span> : null}
          {canExpand ? (
            <button
              type="button"
              className="section-show-all"
              onClick={() => setExpanded((open) => !open)}
            >
              {expanded ? "Show less" : "Show all"}
            </button>
          ) : null}
        </div>
      </div>
      <div className="profile-genres" data-compact={!hasPool || undefined}>
        {visible.map((row, index) => (
          <GenreRow key={row.key} row={row} index={index} maxShare={maxShare} expanded={expanded} />
        ))}
      </div>
      {hasPool ? (
        <div className="profile-chart__legend" aria-hidden="true">
          <span>
            <i className="profile-chart__swatch profile-chart__swatch--you" />
            {subjectLabel}
          </span>
          <span>
            <i className="profile-chart__swatch profile-chart__swatch--pool" />
            Average
          </span>
        </div>
      ) : null}
    </section>
  );
}

function buildPolylinePath(pts: readonly (readonly [number, number])[]) {
  return pts.map(([x, y], i) => `${i === 0 ? "M" : "L"} ${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
}

function buildAreaPath(
  pts: readonly (readonly [number, number])[],
  left: number,
  right: number,
  bottom: number,
) {
  const firstX = pts[0]?.[0].toFixed(1) ?? String(left);
  const lastX = pts[pts.length - 1]?.[0].toFixed(1) ?? String(right);
  return `${buildPolylinePath(pts)} L ${lastX} ${bottom} L ${firstX} ${bottom} Z`;
}

function EraDrift({
  decades,
  pool,
  subjectLabel,
}: {
  decades: NonNullable<Stats["decades"]>;
  pool: PoolStats | null;
  subjectLabel: string;
}) {
  if (!decades.length) return null;
  const userMap = new Map(decades.map((d) => [d.decade, d.share]));
  const poolMap = new Map((pool?.decades ?? []).map((d) => [d.decade, d.share]));
  const allDecades = [...new Set([...userMap.keys(), ...poolMap.keys()])]
    .filter((d) => d >= 1950)
    .sort((a, b) => a - b);
  if (allDecades.length < 2) return null;

  const peakDecade = [...decades].sort((a, b) => b.share - a.share)[0];
  const maxShare = Math.max(
    0.1,
    ...allDecades.flatMap((d) => [userMap.get(d) ?? 0, poolMap.get(d) ?? 0]),
  );
  const left = 12;
  const right = 448;
  const bottom = 84;
  const top = 12;
  const step = (right - left) / Math.max(1, allDecades.length - 1);
  const yOf = (share: number) => bottom - (share / maxShare) * (bottom - top);

  const userPts = allDecades.map((d, i) => [left + i * step, yOf(userMap.get(d) ?? 0)] as const);
  const poolPts = pool?.decades.length
    ? allDecades.map((d, i) => [left + i * step, yOf(poolMap.get(d) ?? 0)] as const)
    : null;
  const areaPath = buildAreaPath(userPts, left, right, bottom);

  return (
    <section className="profile-chart" aria-label="Era drift">
      <div className="profile-chart__head">
        <h3>Era drift</h3>
        {peakDecade ? (
          <span className="profile-chart__sub">Peak: {String(peakDecade.decade).slice(2)}s</span>
        ) : null}
      </div>
      <svg
        className="profile-svg"
        viewBox="0 0 460 88"
        role="img"
        aria-label="Release decade distribution"
      >
        <path className="profile-svg__area" d={areaPath} />
        {poolPts ? (
          <path className="profile-svg__pool-line" d={buildPolylinePath(poolPts)} />
        ) : null}
        <path className="profile-svg__you-line" d={buildPolylinePath(userPts)} />
        {userPts.map(([x, y], i) => {
          const isPeak = peakDecade?.decade === allDecades[i];
          return (
            <circle
              key={allDecades[i]}
              className="profile-svg__dot"
              cx={x}
              cy={y}
              r={isPeak ? 3.5 : 2.8}
            />
          );
        })}
        <line className="profile-svg__axis" x1="0" y1={bottom} x2="460" y2={bottom} />
      </svg>
      <div className="profile-svg__axis-labels" aria-hidden="true">
        {allDecades.map((decade) => (
          <span key={decade} className={peakDecade?.decade === decade ? "is-peak" : undefined}>
            {String(decade).slice(2)}s
          </span>
        ))}
      </div>
      {poolPts ? (
        <div className="profile-chart__legend" aria-hidden="true">
          <span>
            <i className="profile-chart__swatch profile-chart__swatch--you" />
            {subjectLabel}
          </span>
          <span>
            <i className="profile-chart__swatch profile-chart__swatch--dash" />
            Average
          </span>
        </div>
      ) : null}
    </section>
  );
}

function formatObscurityLabel(pct: number | null, medianListeners: number) {
  if (pct === null) return `Median ${formatListeners(medianListeners)}`;
  if (pct <= 50) return `Top ${pct}% obscure`;
  return `Top ${100 - pct}% mainstream`;
}

function ObscurityEnds({ obscurity }: { obscurity: NonNullable<Stats["obscurity"]> }) {
  if (!obscurity.deepest && !obscurity.mainstream) return null;
  return (
    <div className="profile-obscurity__ends">
      {obscurity.deepest ? (
        <span>
          Deepest: <strong>{obscurity.deepest.name}</strong> (
          {formatListeners(obscurity.deepest.listeners)})
        </span>
      ) : null}
      {obscurity.mainstream ? (
        <span>
          Biggest: <strong>{obscurity.mainstream.name}</strong> (
          {formatListeners(obscurity.mainstream.listeners)})
        </span>
      ) : null}
    </div>
  );
}

function interpolateYAtX(pts: readonly (readonly [number, number])[], targetX: number) {
  const first = pts[0];
  const last = pts[pts.length - 1];
  if (!first || !last) return 54;
  if (targetX <= first[0]) return first[1];
  if (targetX >= last[0]) return last[1];
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1];
    const curr = pts[i];
    if (!prev || !curr || targetX > curr[0]) continue;
    const span = curr[0] - prev[0];
    const t = span > 0 ? (targetX - prev[0]) / span : 0;
    return prev[1] + t * (curr[1] - prev[1]);
  }
  return last[1];
}

function ObscurityCurve({
  obscurity,
  pool,
  subjectLabel,
}: {
  obscurity: NonNullable<Stats["obscurity"]>;
  pool: PoolStats;
  subjectLabel: string;
}) {
  const buckets = pool.artists.buckets;
  if (!buckets.length) return null;
  const pct = computeObscurityPercentile(obscurity.medianListeners, pool);
  const maxShare = Math.max(0.001, ...buckets.map((b) => b.share));
  const left = 6;
  const right = 454;
  const bottom = 84;
  const top = 14;
  const logMin = Math.log10(10);
  const logMax = Math.log10(300_000);
  const xForListeners = (val: number) => {
    const clamped = Math.max(10, Math.min(300_000, val));
    const t = (Math.log10(clamped) - logMin) / (logMax - logMin);
    return left + t * (right - left);
  };
  const pts = buckets.map((b) => {
    const high = b.max ?? b.min * 3;
    const mid = Math.sqrt(Math.max(10, b.min) * Math.max(10, high));
    return [xForListeners(mid), bottom - (b.share / maxShare) * (bottom - top)] as const;
  });
  const line = buildPolylinePath(pts);
  const area = buildAreaPath(pts, left, right, bottom);
  const userX = xForListeners(obscurity.medianListeners);
  const userY = interpolateYAtX(pts, userX);
  const poolX = xForListeners(Math.max(10, pool.artists.medianListeners));
  const pctLabel = formatObscurityLabel(pct, obscurity.medianListeners);
  const summary =
    pct !== null ? `${pctLabel} · Median ${formatListeners(obscurity.medianListeners)}` : pctLabel;

  const poolLabelLeft = `${Math.max(24, Math.min(76, (poolX / 460) * 100)).toFixed(1)}%`;

  return (
    <section className="profile-chart" aria-label="Obscurity curve">
      <div className="profile-chart__head">
        <h3>Obscurity curve</h3>
        <span className="profile-chart__sub">{summary}</span>
      </div>
      <svg className="profile-svg" viewBox="0 0 460 88" role="img" aria-label={summary}>
        <path className="profile-svg__area" d={area} />
        <path className="profile-svg__pool-line" d={line} />
        <line className="profile-svg__pool-line" x1={poolX} y1={top} x2={poolX} y2={bottom} />
        <line className="profile-svg__you-line" x1={userX} y1="6" x2={userX} y2={bottom} />
        <circle className="profile-svg__dot" cx={userX} cy={userY} r="3.8" />
        <line className="profile-svg__axis" x1="0" y1={bottom} x2="460" y2={bottom} />
      </svg>
      <div className="profile-svg__axis-labels profile-svg__axis-labels--marked" aria-hidden="true">
        <span>Deep cuts</span>
        <span className="profile-svg__axis-mark" style={{ left: poolLabelLeft }}>
          Average ({formatListeners(pool.artists.medianListeners)})
        </span>
        <span>Mainstream</span>
      </div>
      <div className="profile-chart__legend" aria-hidden="true">
        <span>
          <i className="profile-chart__swatch profile-chart__swatch--you" />
          {subjectLabel}
        </span>
        <span>
          <i className="profile-chart__swatch profile-chart__swatch--dash" />
          Average
        </span>
      </div>
      <ObscurityEnds obscurity={obscurity} />
    </section>
  );
}

function RhythmHeatmap({ heatmap, streakDays }: { heatmap: number[]; streakDays?: number }) {
  const peak = Math.max(1, ...heatmap);
  const peakIdx = heatmap.indexOf(peak);
  const peakDay = DAYS[Math.floor(peakIdx / 24)] ?? "Mon";
  const peakHour = peakIdx % 24;
  const sub = [
    peak > 0 ? `Peak ${peakDay} ${hourName(peakHour)}` : null,
    streakDays && streakDays > 1 ? `${streakDays}d streak` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <section className="profile-chart" aria-label="Listening hours">
      <div className="profile-chart__head">
        <h3>Listening hours</h3>
        {sub ? <span className="profile-chart__sub">{sub}</span> : null}
      </div>
      <div className="profile-heatmap" role="img" aria-label={sub || "Listening by day and hour"}>
        {DAYS.map((day, d) => (
          <div key={day} className="profile-heatmap__row">
            <span className="profile-heatmap__day">{day}</span>
            {Array.from({ length: 24 }, (_, hour) => {
              const count = heatmap[d * 24 + hour] ?? 0;
              const level = count === 0 ? 0 : Math.min(4, Math.ceil((count / peak) * 4));
              return (
                <Tooltip
                  key={hour}
                  placement="top"
                  content={`${day} ${hourName(hour)} · ${playsLabel(count)}`}
                >
                  <span className="profile-heatmap__cell" data-level={level} />
                </Tooltip>
              );
            })}
          </div>
        ))}
        <div className="profile-heatmap__axis" aria-hidden="true">
          <span />
          {HOUR_MARKS.map((hour) => (
            <span key={hour}>{hourName(hour)}</span>
          ))}
        </div>
      </div>
    </section>
  );
}

function HourlyFallback({ hours }: { hours: number[] }) {
  const peak = Math.max(1, ...hours);
  const peakHour = hours.indexOf(peak);
  return (
    <section className="profile-chart" aria-label="Listening hours">
      <div className="profile-chart__head">
        <h3>Listening hours</h3>
        {peakHour >= 0 ? (
          <span className="profile-chart__sub">Peak around {hourName(peakHour)}</span>
        ) : null}
      </div>
      <div className="friend-stats__hours">
        {hours.map((count, hour) => (
          <Tooltip key={hour} placement="top" content={`${hourName(hour)} · ${playsLabel(count)}`}>
            <span
              className="friend-stats__hour"
              data-empty={count ? undefined : ""}
              data-peak={hour === peakHour ? "" : undefined}
              style={{ "--share": count / peak }}
            />
          </Tooltip>
        ))}
      </div>
      <div className="friend-stats__axis" aria-hidden="true">
        {HOUR_MARKS.map((hour) => (
          <span key={hour} style={{ gridColumn: `${hour + 1} / span 6` }}>
            {hourName(hour)}
          </span>
        ))}
      </div>
    </section>
  );
}

export function ProfileTotals({ stats, medianBpm }: { stats: Stats; medianBpm?: number }) {
  const hours = Math.floor(stats.minutes / 60);
  const minutes = stats.minutes % 60;
  const listened = [hours && `${hours.toLocaleString()}h`, minutes && `${minutes}m`]
    .filter(Boolean)
    .join(" ");
  const totals = [
    { value: listened, label: "Listened" },
    { value: stats.plays.toLocaleString(), label: "Plays" },
    { value: stats.uniqueTracks?.toLocaleString(), label: "Tracks" },
    { value: stats.artists.toLocaleString(), label: "Artists" },
    { value: medianBpm && `${medianBpm} BPM`, label: "Median tempo", tempo: true },
  ];
  return (
    <div className="profile-kpis">
      {totals.map((item) =>
        item.value ? (
          <div key={item.label} className="profile-kpi" data-tempo={item.tempo}>
            <strong>{item.value}</strong>
            <span>{item.label}</span>
          </div>
        ) : null,
      )}
    </div>
  );
}

type Listening = NonNullable<TopPlays["listening"]>;
const dayParts: Record<number, [string, string]> = {
  6: ["Morning", "6am to noon"],
  12: ["Afternoon", "Noon to 6pm"],
  18: ["Evening", "6pm to midnight"],
  0: ["Overnight", "Midnight to 6am"],
};

function PeriodAlbum({ album }: { album: Listening["periods"][number]["album"] }) {
  if (!album) return <span />;
  const path = album.mbid
    ? albumPath(album.mbid)
    : resolveAlbumPath({ artistName: album.artist, albumName: album.title });
  return (
    <Link className="profile-period__album" to={path ?? searchPath(album.title)}>
      <FriendArt src={album.artworkUrl} />
      <span>
        <strong>{album.title}</strong>
        <small>{album.artist}</small>
      </span>
    </Link>
  );
}

function ThroughTheDay({ listening }: { listening: Listening }) {
  const { periods, analyzedPlays } = listening;
  const hasTempo = analyzedPlays > 0;
  const hasAlbums = periods.some((period) => period.album);
  if (!periods.length || (!hasAlbums && !hasTempo)) return null;
  return (
    <section className="profile-chart profile-periods" data-tempo={hasTempo || undefined}>
      <div className="profile-chart__head">
        <h3>Through the day</h3>
        {hasTempo && (
          <span className="profile-chart__sub">Tempo from {playsLabel(analyzedPlays)}</span>
        )}
      </div>
      <div className="profile-period profile-period--labels">
        <span>Time of day</span>
        <span>{hasAlbums && "Most played album"}</span>
        {hasTempo && (
          <span>
            <span className="profile-period__range">Median tempo</span>
            <span className="profile-period__mobile">Tempo</span>
          </span>
        )}
        <span>Plays</span>
      </div>
      {periods.map(({ startHour, plays, album, medianBpm }) => (
        <div key={startHour} className="profile-period">
          <span>
            <strong>{dayParts[startHour]?.[0]}</strong>
            <small className="profile-period__range">{dayParts[startHour]?.[1]}</small>
            <small className="profile-period__mobile">{playsLabel(plays)}</small>
          </span>
          <PeriodAlbum album={album} />
          {hasTempo && (
            <span className="profile-period__tempo">
              {medianBpm && (
                <>
                  <span className="profile-period__rule">
                    <i style={{ left: `${Math.max(0, Math.min(100, medianBpm - 70))}%` }} />
                  </span>
                  <strong>
                    {medianBpm} <small>BPM</small>
                  </strong>
                </>
              )}
            </span>
          )}
          <span>{plays.toLocaleString()}</span>
        </div>
      ))}
    </section>
  );
}

function resolveTelemetryDecades(stats: Stats, pool: PoolStats | null) {
  if (!stats.decades?.length) return null;
  if (stats.decades.length >= 2 || pool?.decades.length) return stats.decades;
  return null;
}

function resolveTelemetryCharts(stats: Stats, pool: PoolStats | null) {
  const genres = stats.genres?.length ? stats.genres : null;
  const decades = resolveTelemetryDecades(stats, pool);
  const obscurityChart =
    stats.obscurity && pool?.artists.buckets.length ? { obscurity: stats.obscurity, pool } : null;
  const heatmap = stats.heatmap?.length === 168 ? stats.heatmap : null;
  return { genres, decades, obscurityChart, heatmap };
}

function hasDetailedStats(stats: Stats) {
  return Boolean(stats.genres?.length || stats.decades?.length || stats.obscurity);
}

function ProfileFacts({ stats, listening }: { stats: Stats; listening?: Listening }) {
  const peak = stats.decades?.reduce((a, b) => (a.share >= b.share ? a : b));
  return (
    <div className="profile-facts">
      {listening?.medianBpm && (
        <span className="profile-period__mobile">
          <strong>{listening.medianBpm} BPM</strong> median
        </span>
      )}
      {stats.albumPlayRate !== undefined && (
        <span>
          <strong>{formatPct(stats.albumPlayRate)}</strong> album plays
        </span>
      )}
      {peak && (
        <span>
          <strong>{formatPct(peak.share)}</strong> from the {peak.decade}s
        </span>
      )}
      {stats.discoveryRate !== undefined && (
        <span>
          <strong>{formatPct(stats.discoveryRate)}</strong> new artists
        </span>
      )}
    </div>
  );
}

export function ProfileTelemetry({
  stats,
  listening,
  subjectLabel,
}: {
  stats: Stats;
  listening?: Listening;
  subjectLabel: string;
}) {
  const [more, setMore] = useState(false);
  const poolStats = usePoolStats(more);
  const pool = more ? (poolStats.data?.pool ?? null) : null;
  const { genres, decades, obscurityChart, heatmap } = resolveTelemetryCharts(stats, pool);

  const hasMore = hasDetailedStats(stats);
  return (
    <section className="profile-telemetry" aria-label="Listening stats">
      <div className="native-library-section-heading">
        <h2>Listening stats</h2>
        {hasMore && (
          <button
            type="button"
            className="section-show-all"
            aria-expanded={more}
            onClick={() => setMore(!more)}
          >
            {more ? "Show less" : "More stats"}
          </button>
        )}
      </div>
      <div className="profile-charts">
        {heatmap ? (
          <RhythmHeatmap heatmap={heatmap} streakDays={stats.streakDays} />
        ) : (
          <HourlyFallback hours={stats.hours} />
        )}
        {genres && <GenreOverIndex genres={genres} pool={pool} subjectLabel={subjectLabel} />}
        {more && decades && <EraDrift decades={decades} pool={pool} subjectLabel={subjectLabel} />}
        {obscurityChart && (
          <ObscurityCurve
            obscurity={obscurityChart.obscurity}
            pool={obscurityChart.pool}
            subjectLabel={subjectLabel}
          />
        )}
      </div>
      {listening && <ThroughTheDay listening={listening} />}
      <ProfileFacts stats={stats} listening={listening} />
    </section>
  );
}
