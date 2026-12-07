import { useQuery } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { Link } from "react-router";
import Tooltip from "../components/Tooltip";
import { resolveArtistPath } from "../navigation/resolveLinks.ts";
import { queryKeys } from "../queryClient";
import { peopleClient } from "../utils/api/clients/people.ts";
import {
  computeGenreLift,
  computeObscurityPercentile,
  computeTasteOverlap,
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

export function usePoolStats(enabled = true) {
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

export function ProfileOverlapStrip({
  viewer,
  friend,
}: {
  viewer: TopPlays | null | undefined;
  friend: TopPlays | null | undefined;
}) {
  const overlap = computeTasteOverlap(viewer, friend);
  if (
    !overlap ||
    (!overlap.sharedArtists.length &&
      !overlap.sharedGenres.length &&
      !overlap.unheardArtists.length)
  ) {
    return null;
  }
  const sharedSummary = [
    overlap.sharedArtists.length
      ? `${overlap.sharedArtists.length} shared ${overlap.sharedArtists.length === 1 ? "artist" : "artists"}`
      : null,
    overlap.sharedGenres.length
      ? `Both play ${overlap.sharedGenres.slice(0, 2).join(" & ")}`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <section className="profile-overlap" aria-label="Taste overlap">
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
    </section>
  );
}

function GenreOverIndex({
  genres,
  pool,
}: {
  genres: NonNullable<Stats["genres"]>;
  pool: PoolStats | null;
}) {
  const rows = computeGenreLift(genres, pool, 6);
  if (!rows.length) return null;
  const maxShare = Math.max(0.05, ...rows.flatMap((row) => [row.userShare, row.poolShare ?? 0]));
  const hasPool = rows.some((row) => row.poolShare !== null);
  return (
    <section className="profile-chart" aria-label="Genre over-index">
      <div className="profile-chart__head">
        <h2>{hasPool ? "Genre over-index" : "Top genres"}</h2>
        {hasPool ? <span className="profile-chart__sub">vs. AurralBrainz pool</span> : null}
      </div>
      <div className="profile-genres">
        {rows.map((row) => {
          const youWidth = `${Math.min(100, (row.userShare / maxShare) * 100)}%`;
          const poolLeft =
            row.poolShare !== null ? `${Math.min(98, (row.poolShare / maxShare) * 100)}%` : null;
          const tip =
            row.poolShare !== null && row.lift !== null
              ? `${row.name}: ${formatPct(row.userShare)} of your plays vs. ${formatPct(row.poolShare)} in pool (${formatLift(row.lift)})`
              : `${row.name}: ${formatPct(row.userShare)} of your plays`;
          return (
            <Tooltip key={row.key} placement="top" content={tip}>
              <div className="profile-genres__row">
                <span className="profile-genres__name">{row.name}</span>
                <div className="profile-genres__track">
                  <span className="profile-genres__you" style={{ width: youWidth }} />
                  {poolLeft ? (
                    <span className="profile-genres__pool" style={{ left: poolLeft }} />
                  ) : null}
                </div>
                <span
                  className="profile-genres__lift"
                  data-low={row.lift !== null && row.lift < 1 ? "" : undefined}
                >
                  {row.lift !== null ? formatLift(row.lift) : formatPct(row.userShare)}
                </span>
              </div>
            </Tooltip>
          );
        })}
      </div>
      {hasPool ? (
        <div className="profile-chart__legend" aria-hidden="true">
          <span>
            <i className="profile-chart__swatch profile-chart__swatch--you" />
            You
          </span>
          <span>
            <i className="profile-chart__swatch profile-chart__swatch--pool" />
            Pool baseline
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
}: {
  decades: NonNullable<Stats["decades"]>;
  pool: PoolStats | null;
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
  const left = 18;
  const right = 282;
  const bottom = 74;
  const top = 14;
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
        <h2>Era drift</h2>
        {peakDecade ? (
          <span className="profile-chart__sub">Peak: {String(peakDecade.decade).slice(2)}s</span>
        ) : null}
      </div>
      <svg
        className="profile-svg"
        viewBox="0 0 300 96"
        role="img"
        aria-label="Release decade distribution"
      >
        <path className="profile-svg__area" d={areaPath} />
        {poolPts ? (
          <path className="profile-svg__pool-line" d={buildPolylinePath(poolPts)} />
        ) : null}
        <path className="profile-svg__you-line" d={buildPolylinePath(userPts)} />
        {userPts.map(([x, y], i) => (
          <g key={allDecades[i]}>
            <circle className="profile-svg__dot" cx={x} cy={y} r="2.6" />
            <text className="profile-svg__label" x={x} y="90" textAnchor="middle">
              {String(allDecades[i]).slice(2)}s
            </text>
          </g>
        ))}
        <line className="profile-svg__axis" x1="8" y1={bottom} x2="292" y2={bottom} />
      </svg>
      {poolPts ? (
        <div className="profile-chart__legend" aria-hidden="true">
          <span>
            <i className="profile-chart__swatch profile-chart__swatch--you" />
            You
          </span>
          <span>
            <i className="profile-chart__swatch profile-chart__swatch--dash" />
            Pool baseline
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

function ObscurityCurve({
  obscurity,
  pool,
}: {
  obscurity: NonNullable<Stats["obscurity"]>;
  pool: PoolStats;
}) {
  const buckets = pool.artists.buckets;
  if (!buckets.length) return null;
  const pct = computeObscurityPercentile(obscurity.medianListeners, pool);
  const maxShare = Math.max(0.05, ...buckets.map((b) => b.share));
  const left = 10;
  const right = 290;
  const bottom = 76;
  const top = 16;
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
  const poolX = xForListeners(Math.max(10, pool.artists.medianListeners));
  const labelLeft = userX > 150;
  const labelX = labelLeft ? userX - 6 : userX + 6;
  const labelAnchor = labelLeft ? "end" : "start";
  const pctLabel = formatObscurityLabel(pct, obscurity.medianListeners);

  return (
    <section className="profile-chart" aria-label="Obscurity curve">
      <div className="profile-chart__head">
        <h2>Obscurity curve</h2>
        <span className="profile-chart__sub">ListenBrainz listeners</span>
      </div>
      <svg className="profile-svg" viewBox="0 0 300 96" role="img" aria-label={pctLabel}>
        <path className="profile-svg__area" d={area} />
        <path className="profile-svg__pool-line" d={line} />
        <line className="profile-svg__pool-line" x1={poolX} y1="16" x2={poolX} y2={bottom} />
        <line className="profile-svg__you-line" x1={userX} y1="10" x2={userX} y2={bottom} />
        <circle className="profile-svg__dot" cx={userX} cy="38" r="3.5" />
        <text className="profile-svg__callout" x={labelX} y="16" textAnchor={labelAnchor}>
          {pctLabel}
        </text>
        <text className="profile-svg__label" x={labelX} y="28" textAnchor={labelAnchor}>
          Median {formatListeners(obscurity.medianListeners)}
        </text>
        <line className="profile-svg__axis" x1={left} y1={bottom} x2={right} y2={bottom} />
        <text className="profile-svg__label" x={left} y="90">
          Deep cuts
        </text>
        <text className="profile-svg__label" x={poolX} y="90" textAnchor="middle">
          Pool ({formatListeners(pool.artists.medianListeners)})
        </text>
        <text className="profile-svg__label" x={right} y="90" textAnchor="end">
          Mainstream
        </text>
      </svg>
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
    <section className="profile-chart" aria-label="Listening rhythm">
      <div className="profile-chart__head">
        <h2>Listening rhythm</h2>
        {sub ? <span className="profile-chart__sub">{sub}</span> : null}
      </div>
      <div className="profile-heatmap" role="img" aria-label={sub || "Listening by day and hour"}>
        {DAYS.map((day, d) => (
          <div key={day} className="profile-heatmap__row">
            <span className="profile-heatmap__day">{day}</span>
            {Array.from({ length: 24 }, (_, hour) => {
              const count = heatmap[d * 24 + hour] ?? 0;
              const level = count === 0 ? 0 : Math.min(4, Math.ceil((count / peak) * 4));
              return <span key={hour} className="profile-heatmap__cell" data-level={level} />;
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
        <h2>Listening rhythm</h2>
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

function buildObscurityOrUniqueKpi(stats: Stats, obscurePct: number | null) {
  if (obscurePct !== null) {
    return [
      {
        value: obscurePct <= 50 ? `Top ${obscurePct}%` : `Top ${100 - obscurePct}%`,
        label: obscurePct <= 50 ? "Obscurity vs. pool" : "Mainstream vs. pool",
      },
    ];
  }
  if (stats.uniqueTracks !== undefined) {
    return [{ value: String(stats.uniqueTracks), label: "Unique tracks" }];
  }
  return [];
}

function buildDiscoveryOrStreakKpi(stats: Stats) {
  if (stats.discoveryRate !== undefined) {
    return [{ value: formatPct(stats.discoveryRate), label: "New artists" }];
  }
  if (stats.streakDays && stats.streakDays > 1) {
    return [{ value: `${stats.streakDays}d`, label: "Longest streak" }];
  }
  return [];
}

function buildTelemetryKpis(stats: Stats, pool: PoolStats | null) {
  const listened = stats.minutes >= 60 ? `${Math.round(stats.minutes / 60)}h` : `${stats.minutes}m`;
  const obscurePct = stats.obscurity
    ? computeObscurityPercentile(stats.obscurity.medianListeners, pool)
    : null;
  return [
    { value: String(stats.plays), label: stats.plays === 1 ? "Play" : "Plays" },
    ...(stats.minutes ? [{ value: listened, label: "Listened" }] : []),
    { value: String(stats.artists), label: stats.artists === 1 ? "Artist" : "Artists" },
    ...buildObscurityOrUniqueKpi(stats, obscurePct),
    ...(stats.albumPlayRate !== undefined
      ? [{ value: formatPct(stats.albumPlayRate), label: "Album plays" }]
      : []),
    ...buildDiscoveryOrStreakKpi(stats),
  ];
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

export function ProfileTelemetry({ stats, pool }: { stats: Stats; pool: PoolStats | null }) {
  const kpis = buildTelemetryKpis(stats, pool);
  const { genres, decades, obscurityChart, heatmap } = resolveTelemetryCharts(stats, pool);

  return (
    <div className="profile-telemetry">
      <div className="profile-kpis">
        {kpis.map((item) => (
          <div key={item.label} className="profile-kpi">
            <strong>{item.value}</strong>
            <span>{item.label}</span>
          </div>
        ))}
      </div>
      <div className="profile-charts">
        {genres ? <GenreOverIndex genres={genres} pool={pool} /> : null}
        {decades ? <EraDrift decades={decades} pool={pool} /> : null}
        {obscurityChart ? (
          <ObscurityCurve obscurity={obscurityChart.obscurity} pool={obscurityChart.pool} />
        ) : null}
        {heatmap ? (
          <RhythmHeatmap heatmap={heatmap} streakDays={stats.streakDays} />
        ) : (
          <HourlyFallback hours={stats.hours} />
        )}
      </div>
    </div>
  );
}
