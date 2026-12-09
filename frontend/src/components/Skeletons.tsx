import { Play } from "./icons";
import type { ElementType, ReactNode, Ref } from "react";
import type { DiscoverFeedStyle } from "../../../lib/discoverLayout.ts";

type LibraryCardKind = "album" | "artist" | "playlist";
type RailKind = "album" | "artist" | "playlist";
type SearchResultsMode = "all" | "songs" | "albums" | "artist-list" | "artists" | "round-artists";

const range = (count: number) => Array.from({ length: count }, (_, index) => index);

const TEXT_WIDTHS = ["72%", "58%", "84%", "64%"];
const COVER_CLASS: Partial<Record<LibraryCardKind, string>> = {
  artist: " native-library-card__cover--round",
  playlist: " playlists-page__cover",
};
const isTallCard = (index: number) => index % 3 === 1;
const textWidth = (index: number, offset = 0) => TEXT_WIDTHS[(index + offset) % TEXT_WIDTHS.length];

export function SkeletonStatus({
  label,
  as: Tag = "div",
  className = "",
  children,
}: {
  label: string;
  as?: ElementType;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <Tag
      className={`skeleton-status${className ? ` ${className}` : ""}`}
      role="status"
      aria-busy="true"
    >
      <span className="sr-only">{label}</span>
      <div className="skeleton-status__body" aria-hidden="true">
        {children}
      </div>
    </Tag>
  );
}

export function SkeletonText({ width = "60%" }: { width?: string }) {
  return (
    <span className="skeleton-text" style={{ "--skeleton-width": width }}>
      {"\u200b"}
    </span>
  );
}

export function SkeletonShape({
  as: Tag = "span",
  className = "",
  children = null,
}: {
  as?: ElementType;
  className?: string;
  children?: ReactNode;
}) {
  return <Tag className={`${className} skeleton-shape`}>{children}</Tag>;
}

export function SkeletonDiscoverCard({
  kind = "artist",
  index = 0,
}: {
  kind?: RailKind;
  index?: number;
}) {
  const cover = <SkeletonShape as="div" className="artist-discover-card__cover" />;
  return (
    <div className={`artist-discover-card artist-discover-card--${kind}`}>
      {kind === "album" ? <div className="artist-discover-card__cover-wrap">{cover}</div> : cover}
      <div className="artist-discover-card__content">
        <div className="artist-discover-card__text">
          <div className="artist-card-title-row--discover">
            <span className="artist-card-title--discover skeleton-grow">
              {isTallCard(index) ? <SkeletonText width="100%" /> : null}
              <SkeletonText width={textWidth(index)} />
            </span>
          </div>
          <p className="artist-card-meta--discover">
            <SkeletonText width={textWidth(index, 2)} />
          </p>
          {kind === "album" ? (
            <p className="artist-card-meta--discover">
              <SkeletonText width="35%" />
            </p>
          ) : null}
        </div>
        {kind === "artist" ? <div className="artist-discover-card__menu" /> : null}
      </div>
    </div>
  );
}

export function SkeletonFeedPage({ label }: { label: string }) {
  return (
    <SkeletonStatus label={label} className="feed-page__content">
      <div className="feed-lead">
        <SkeletonShape className="feed-lead__art" />
        <div className="feed-lead__body">
          <span className="feed-lead__title">
            <SkeletonText width="80%" />
          </span>
          <span className="feed-lead__meta">
            <SkeletonText width="55%" />
          </span>
        </div>
      </div>
      <div className="feed-page__list">
        {range(5).map((index) => (
          <SkeletonFeedTile key={index} feedStyle="list" />
        ))}
      </div>
    </SkeletonStatus>
  );
}

export function SkeletonReleaseCard({
  index = 0,
  search = false,
}: {
  index?: number;
  search?: boolean;
}) {
  const cover = search ? (
    <div className="search-album-results__cover-wrap">
      <SkeletonShape
        as="div"
        className="artist-release-card__cover search-album-results__cover-link"
      />
    </div>
  ) : (
    <SkeletonShape as="div" className="artist-release-card__cover" />
  );
  return (
    <article className={`artist-release-card${search ? " search-album-card" : ""}`}>
      {cover}
      <h2
        className={
          search ? "search-album-card__title" : "artist-release-card__title artist-truncate"
        }
      >
        <SkeletonText width={textWidth(index)} />
      </h2>
      <p className="artist-release-card__meta artist-truncate">
        <SkeletonText width={textWidth(index, 2)} />
      </p>
      {search ? null : (
        <p className="artist-release-card__metric">
          <SkeletonText width="2.5em" />
        </p>
      )}
    </article>
  );
}

export function SkeletonSearchResults({
  mode = "all",
  count = 12,
  gridColumns,
}: {
  mode?: SearchResultsMode;
  count?: number;
  gridColumns?: number;
}) {
  if (mode === "albums") {
    return (
      <div className="artist-albums-grid">
        {range(count).map((index) => (
          <SkeletonReleaseCard key={index} index={index} search />
        ))}
      </div>
    );
  }
  if (mode === "artist-list") {
    return (
      <div className="artist-release-list search-artist-list">
        {range(count).map((index) => (
          <article key={index} className="artist-release-list-item search-artist-results__item">
            <SkeletonShape as="div" className="artist-discover-card__cover artist-list-cover" />
            <div className="artist-min-0">
              <h2 className="artist-release-card__title artist-truncate">
                <SkeletonText width={textWidth(index)} />
              </h2>
              <p className="artist-release-card__meta artist-truncate">
                <SkeletonText width={textWidth(index, 2)} />
              </p>
            </div>
            <div className="artist-discover-card__menu" />
          </article>
        ))}
      </div>
    );
  }
  if (mode === "artists" || mode === "round-artists") {
    return (
      <div
        className={`artist-release-grid${mode === "round-artists" ? " search-artist-grid--round" : ""}`}
        style={
          gridColumns
            ? { gridTemplateColumns: `repeat(${gridColumns}, minmax(0, 1fr))` }
            : undefined
        }
      >
        {range(count).map((index) => (
          <SkeletonDiscoverCard key={index} index={index} />
        ))}
      </div>
    );
  }
  if (mode === "songs") return <SkeletonSongRows count={count} />;
  return (
    <div className="search-page__unified">
      <div className="search-hero">
        <section>
          <div className="artist-discover-rail__header">
            <h2 className="artist-section-title--discover">
              <SkeletonText width="6em" />
            </h2>
          </div>
          <div className="search-top">
            <SkeletonShape className="search-top__art" />
            <div className="search-top__body">
              <span className="search-top__name">
                <SkeletonText width="8em" />
              </span>
              <p className="search-top__meta">
                <SkeletonText width="5em" />
              </p>
            </div>
          </div>
        </section>
        <section>
          <div className="artist-discover-rail__header">
            <h2 className="artist-section-title--discover">
              <SkeletonText width="4em" />
            </h2>
          </div>
          <SkeletonSongRows count={4} />
        </section>
      </div>
      <section className="artist-discover-rail">
        <div className="artist-discover-rail__header">
          <h2 className="artist-section-title--discover">
            <SkeletonText width="5em" />
          </h2>
        </div>
        <div className="artist-discover-rail__content">
          {range(8).map((index) => (
            <div key={index} className="artist-discover-shelf-card">
              <SkeletonReleaseCard index={index} search />
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

function SkeletonSongRows({ count }: { count: number }) {
  return (
    <div className="search-songs">
      {range(count).map((index) => (
        <div key={index} className="search-song">
          <SkeletonShape className="search-song__cover" />
          <span className="search-song__copy">
            <span className="search-song__title">
              <SkeletonText width={textWidth(index)} />
            </span>
            <span className="search-song__artist">
              <SkeletonText width={textWidth(index, 2)} />
            </span>
          </span>
          <span className="search-song__album">
            <SkeletonText width={textWidth(index, 1)} />
          </span>
          <span className="search-song__time">
            <SkeletonText width="2.5em" />
          </span>
          <span />
        </div>
      ))}
    </div>
  );
}

export function SkeletonFeedTile({
  feedStyle,
  round = false,
}: {
  feedStyle: DiscoverFeedStyle;
  round?: boolean;
}) {
  return (
    <div className={`discover-feed-tile discover-feed-tile--${feedStyle}`}>
      <div className="discover-feed-tile__body">
        <SkeletonShape
          className={`discover-feed-tile__art${round ? " discover-feed-tile__art--round" : ""}`}
        />
        <span className="discover-feed-tile__text">
          <span className="discover-feed-tile__title">
            <SkeletonText width="80%" />
          </span>
          <span className="discover-feed-tile__meta">
            <SkeletonText width="50%" />
          </span>
        </span>
      </div>
    </div>
  );
}

export function SkeletonRail({ count = 8, kind = "artist" }: { count?: number; kind?: RailKind }) {
  return (
    <section className="artist-discover-rail">
      <div className="artist-discover-rail__header">
        <div className="artist-discover-rail__title-group">
          <h2 className="artist-section-title--discover">
            <SkeletonText width="9em" />
          </h2>
        </div>
      </div>
      <div className="artist-discover-rail__content">
        {range(count).map((index) => (
          <div key={index} className="artist-discover-shelf-card">
            <SkeletonDiscoverCard kind={kind} index={index} />
          </div>
        ))}
      </div>
    </section>
  );
}

export function SkeletonLibraryCard({
  kind = "album",
  index = 0,
}: {
  kind?: LibraryCardKind;
  index?: number;
}) {
  return (
    <article className="native-library-card">
      <div className="native-library-card__cover-wrap">
        <SkeletonShape className={`native-library-card__cover${COVER_CLASS[kind] || ""}`} />
      </div>
      <div className="native-library-card__body">
        {kind === "playlist" ? (
          <span className="native-library-card__title playlists-page__title">
            <SkeletonText width={textWidth(index)} />
          </span>
        ) : (
          <div className="native-library-card__title-row">
            <span className="native-library-card__title">
              <SkeletonText width={textWidth(index)} />
            </span>
            <span className="native-library-favorite" />
          </div>
        )}
        {kind === "album" ? (
          <span className="native-library-card__artist">
            <SkeletonText width={textWidth(index, 1)} />
          </span>
        ) : null}
        <span className="native-library-card__meta">
          <SkeletonText width="42%" />
        </span>
      </div>
    </article>
  );
}

export function SkeletonLibraryGrid({
  ref,
  count = 14,
  kind = "album",
  className = "native-library-grid",
}: {
  ref?: Ref<HTMLDivElement>;
  count?: number;
  kind?: LibraryCardKind;
  className?: string;
}) {
  return (
    <div ref={ref} className={className}>
      {range(count).map((index) => (
        <SkeletonLibraryCard key={index} kind={kind} index={index} />
      ))}
    </div>
  );
}

export function SkeletonTrackList({
  count = 10,
  variant = "collection",
}: {
  count?: number;
  variant?: "collection" | "release" | "compact";
}) {
  const isCollection = variant === "collection";
  const hasCover = variant !== "release";
  return (
    <div className={`native-library-track-list native-library-track-list--${variant}`}>
      {variant === "compact" ? null : (
        <div className="native-library-track native-library-track--heading">
          <span />
          <span className="native-library-track__number">#</span>
          {isCollection ? <span /> : null}
          <span>Title</span>
          {isCollection ? <span>Artist</span> : null}
          {isCollection ? <span>Album</span> : null}
          <span className="native-library-track__time">Time</span>
          <span />
          <span />
          <span />
        </div>
      )}
      <div>
        {range(count).map((index) => (
          <div key={index} className="native-library-track">
            <span />
            <span className="native-library-track__number">
              <SkeletonText width="1em" />
            </span>
            {hasCover ? (
              <SkeletonShape className="native-library-track__cover">
                <span />
              </SkeletonShape>
            ) : null}
            <span className="native-library-track__title">
              <span>
                <SkeletonText width={textWidth(index)} />
              </span>
            </span>
            {isCollection ? (
              <span className="native-library-track__link native-library-track__artist">
                <SkeletonText width={textWidth(index, 1)} />
              </span>
            ) : null}
            {isCollection ? (
              <span className="native-library-track__link native-library-track__album">
                <SkeletonText width={textWidth(index, 2)} />
              </span>
            ) : null}
            <span className="native-library-track__time">
              <SkeletonText width="2.25em" />
            </span>
            <span />
            <span />
            <span />
          </div>
        ))}
      </div>
    </div>
  );
}

export function SkeletonCollectionTracks({
  count = 10,
  toolbar = true,
}: {
  count?: number;
  toolbar?: boolean;
}) {
  return (
    <div className="collection-tracks">
      {toolbar ? (
        <div className="collection-tracks__toolbar">
          <SkeletonShape className="native-library-icon-button" />
        </div>
      ) : null}
      <SkeletonTrackList count={count} />
    </div>
  );
}

export function SkeletonPlayButtons({ icons = 2 }: { icons?: number }) {
  return (
    <>
      <SkeletonShape className="native-library-page-play">
        <Play aria-hidden="true" />
        Play
      </SkeletonShape>
      {range(icons).map((index) => (
        <SkeletonShape key={index} className="native-library-favorite" />
      ))}
    </>
  );
}

export function SkeletonCollectionHeader({
  subtitle = false,
  description = false,
  icons = 2,
}: {
  subtitle?: boolean;
  description?: boolean;
  icons?: number;
}) {
  return (
    <header className="native-library-detail__hero collection-header">
      <div className="native-library-detail__cover">
        <SkeletonShape className="skeleton-fill" />
      </div>
      <div className="native-library-detail__body">
        <h1 className="collection-header__title">
          <SkeletonText width="8em" />
        </h1>
        {description && (
          <div className="collection-header__subtitle">
            <p className="collection-header__description">
              <SkeletonText width="24em" />
            </p>
          </div>
        )}
        {!description && subtitle && (
          <div className="collection-header__subtitle">
            <span className="native-library-detail__artist">
              <SkeletonText width="7em" />
            </span>
          </div>
        )}
        <p className="native-library-detail__meta">
          <SkeletonText width="11em" />
        </p>
        <div className="native-library-detail__actions">
          <SkeletonPlayButtons icons={icons} />
        </div>
      </div>
    </header>
  );
}

export function SkeletonAlbumDetail({ label }: { label: string }) {
  return (
    <SkeletonStatus label={label} className="native-library-detail">
      <SkeletonCollectionHeader subtitle icons={4} />
      <SkeletonTrackList count={12} variant="release" />
    </SkeletonStatus>
  );
}

export function SkeletonLibraryArtist({ label }: { label: string }) {
  return (
    <SkeletonStatus label={label}>
      <div className="library-artist">
        <div className="library-artist__hero">
          <div className="library-artist__photo">
            <SkeletonShape className="skeleton-fill" />
          </div>
          <div className="library-artist__body">
            <h1 className="library-artist__name">
              <SkeletonText width="4em" />
            </h1>
            <p className="library-artist__meta">
              <SkeletonText width="12em" />
            </p>
            <div className="library-artist__actions native-library-detail__actions">
              <SkeletonShape className="btn btn-round-lg library-artist__play" />
              {range(3).map((index) => (
                <SkeletonShape key={index} className="native-library-favorite" />
              ))}
            </div>
          </div>
        </div>
        <section className="library-artist__section">
          <div className="native-library-section-heading">
            <h2>Most played</h2>
          </div>
          <SkeletonTrackList count={10} variant="compact" />
        </section>
        <section className="library-artist__section">
          <div className="native-library-section-heading">
            <h2>Albums</h2>
          </div>
          <SkeletonLibraryGrid count={6} className="native-library-grid library-artist__grid" />
        </section>
      </div>
    </SkeletonStatus>
  );
}

export function SkeletonPageTitle({ label }: { label: string }) {
  return (
    <SkeletonStatus label={label}>
      <h1 className="page-title">
        <SkeletonText width="5em" />
      </h1>
    </SkeletonStatus>
  );
}

export function SkeletonActivityList({
  count = 8,
  dateGroup = false,
  hint = false,
  actions = 1,
}: {
  count?: number;
  dateGroup?: boolean;
  hint?: boolean;
  actions?: number;
}) {
  return (
    <div className="activity-list">
      {dateGroup ? (
        <div className="activity-list__date-group">
          <SkeletonText width="3em" />
        </div>
      ) : null}
      {range(count).map((index) => (
        <article key={index} className="activity-row">
          <SkeletonShape className="activity-row__status" />
          <div className="activity-row__details">
            <h2 className="activity-row__title">
              <SkeletonText width={textWidth(index)} />
            </h2>
            <p className="activity-row__meta">
              <SkeletonText width={textWidth(index, 2)} />
            </p>
            {hint ? (
              <p className="activity-row__hint">
                <SkeletonText width="40%" />
              </p>
            ) : null}
          </div>
          <span className="activity-row__status-label">
            <SkeletonText width="5em" />
          </span>
          <span className="activity-row__time">
            <SkeletonText width="4em" />
          </span>
          <div className="activity-row__actions">
            {range(actions).map((action) => (
              <SkeletonShape key={action} className="native-library-icon-button" />
            ))}
          </div>
        </article>
      ))}
    </div>
  );
}
