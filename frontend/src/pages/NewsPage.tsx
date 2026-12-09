import "./NewsPage.css";
import { useEffect, useRef, useState, type RefObject } from "react";
import { AlertCircle, Newspaper } from "../components/icons";
import { SettingsLink } from "../navigation/settingsRoute";
import { useAuth } from "../contexts/AuthContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useLibraryNews } from "../hooks/useLibraryNews";
import { DiscoverRail } from "../components/DiscoverRail";
import { NewsFeedRow, NewsFeedTile, NewsLead } from "../components/DiscoverFeed";
import { DotLoader } from "../components/DotLoader";
import { useArtistTint } from "../hooks/useCollectionTint.ts";
import { SkeletonFeedPage } from "../components/Skeletons";
import StatePanel from "../components/StatePanel";
import { newsDayLabel, splitFeed } from "../utils/feedSections.ts";

const NEWS_PAGE_SIZE = 24;

const NEWS_FILTERS = [
  { highlighted: false, label: "All" },
  { highlighted: true, label: "Your artists" },
];

type NewsArticle = ReturnType<typeof useLibraryNews>["articles"][number];

function NewsFeedContent({
  lead,
  shelf,
  groups,
  refreshWarning,
  hasMore,
  loadingMore,
  loadMoreRef,
  onDisableFeed,
}: {
  lead: NewsArticle;
  shelf: NewsArticle[];
  groups: { label: string; items: NewsArticle[] }[];
  refreshWarning: string;
  hasMore: boolean;
  loadingMore: boolean;
  loadMoreRef: React.RefObject<HTMLDivElement | null>;
  onDisableFeed: ReturnType<typeof useLibraryNews>["disableFeed"] | undefined;
}) {
  return (
    <section className="feed-page__content">
      {refreshWarning ? (
        <p className="feed-page__notice" role="status">
          {refreshWarning}
        </p>
      ) : null}
      <NewsLead key={lead.id} article={lead} onDisableFeed={onDisableFeed} />
      {shelf.length > 0 ? (
        <DiscoverRail title="Latest">
          {shelf.map((article) => (
            <NewsFeedTile
              key={article.id}
              article={article}
              feedStyle="wide"
              onDisableFeed={onDisableFeed}
            />
          ))}
        </DiscoverRail>
      ) : null}
      {groups.map((group) => (
        <section key={group.label} className="feed-page__group">
          <h2 className="artist-section-title--discover">{group.label}</h2>
          <div className="feed-page__list feed-page__list--news">
            {group.items.map((article) => (
              <NewsFeedRow key={article.id} article={article} onDisableFeed={onDisableFeed} />
            ))}
          </div>
        </section>
      ))}
      {hasMore ? (
        <div ref={loadMoreRef} className="feed-page__load-more" aria-live="polite">
          {loadingMore ? <DotLoader size="sm" label={null} /> : "Loading more stories…"}
        </div>
      ) : null}
    </section>
  );
}

function NewsPageHeader({
  newsConfigured,
  highlightedOnly,
  onSelectFilter,
}: {
  newsConfigured: boolean;
  highlightedOnly: boolean;
  onSelectFilter: (highlighted: boolean) => void;
}) {
  return (
    <header className="feed-page__header">
      <div className="feed-page__title-row">
        <h1 className="page-title">News</h1>
      </div>
      {newsConfigured ? (
        <div className="artist-tabs" role="group" aria-label="News filters">
          {NEWS_FILTERS.map((entry) => (
            <button
              key={entry.label}
              type="button"
              className={`artist-tab${entry.highlighted === highlightedOnly ? " is-active" : ""}`}
              aria-pressed={entry.highlighted === highlightedOnly}
              onClick={() => onSelectFilter(entry.highlighted)}
            >
              {entry.label}
            </button>
          ))}
        </div>
      ) : null}
    </header>
  );
}

function NewsPageBody({
  newsConfigured,
  canManageServer,
  loading,
  articlesCount,
  lead,
  shelf,
  groups,
  error,
  refreshWarning,
  highlightedOnly,
  hasMore,
  loadingMore,
  loadMoreRef,
  onDisableFeed,
}: {
  newsConfigured: boolean;
  canManageServer: boolean;
  loading: boolean;
  articlesCount: number;
  lead: NewsArticle | null | undefined;
  shelf: NewsArticle[];
  groups: { label: string; items: NewsArticle[] }[];
  error: string | null;
  refreshWarning: string;
  highlightedOnly: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  loadMoreRef: React.RefObject<HTMLDivElement | null>;
  onDisableFeed: ReturnType<typeof useLibraryNews>["disableFeed"] | undefined;
}) {
  if (!newsConfigured) {
    return (
      <StatePanel
        icon={<Newspaper />}
        title="Enable News"
        message={
          canManageServer
            ? "Turn on News in Settings → Discovery."
            : "An admin needs to turn on News."
        }
      >
        {canManageServer ? (
          <SettingsLink to="notifications/news" className="btn btn-primary">
            Open News settings
          </SettingsLink>
        ) : null}
      </StatePanel>
    );
  }
  if (loading && articlesCount === 0) return <SkeletonFeedPage label="Loading news" />;
  if (lead) {
    return (
      <NewsFeedContent
        lead={lead}
        shelf={shelf}
        groups={groups}
        refreshWarning={refreshWarning}
        hasMore={hasMore}
        loadingMore={loadingMore}
        loadMoreRef={loadMoreRef}
        onDisableFeed={onDisableFeed}
      />
    );
  }
  if (error) {
    return (
      <StatePanel role="alert" icon={<AlertCircle />} title="Couldn’t load news" message={error} />
    );
  }
  const fallbackEmpty = highlightedOnly
    ? "No recent news for your Library or recommended artists."
    : "No recent stories.";
  return (
    <StatePanel
      icon={<Newspaper />}
      title={highlightedOnly ? "No stories about your artists" : "No recent stories"}
      message={refreshWarning || fallbackEmpty}
    />
  );
}

function useInfiniteScrollTrigger(
  loadMoreRef: RefObject<HTMLDivElement | null>,
  hasMore: boolean,
  loadMore: () => Promise<unknown>,
) {
  useEffect(() => {
    const node = loadMoreRef.current;
    if (!hasMore || !node) return undefined;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) void loadMore();
      },
      { rootMargin: "600px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMore, loadMore, loadMoreRef]);
}

function useNewsPageState(newsConfigured: boolean, highlightedOnly: boolean) {
  const news = useLibraryNews({
    enabled: newsConfigured,
    limit: NEWS_PAGE_SIZE,
    mode: highlightedOnly ? "matched" : "top",
  });
  const refreshWarning = news.error || news.refresh?.warning || "";
  const feed = splitFeed(
    news.articles,
    (article) => newsDayLabel(article.publishedAt),
    (article, index) => index < NEWS_PAGE_SIZE && article.artists.length > 0,
  );
  const leadArtist = feed.lead?.artists.find((artist) => artist.artistMbid);
  const tint = useArtistTint(feed.lead?.imageUrl, leadArtist?.artistMbid, leadArtist?.artistName);
  return { ...news, ...feed, refreshWarning, tint };
}

export default function NewsPage() {
  useDocumentTitle("News");
  const { user, bootstrap, hasPermission } = useAuth();
  const canManageServer = hasPermission("accessSettings");
  const newsConfigured = bootstrap?.newsConfigured === true;
  const [highlightedOnly, setHighlightedOnly] = useState(false);
  const loadMoreRef = useRef<HTMLDivElement>(null);
  const {
    articles,
    loading,
    loadingMore,
    hasMore,
    loadMore,
    error,
    disableFeed,
    refreshWarning,
    lead,
    shelf,
    groups,
    tint,
  } = useNewsPageState(newsConfigured, highlightedOnly);
  const onDisableFeed = user?.role === "admin" ? disableFeed : undefined;

  useInfiniteScrollTrigger(loadMoreRef, hasMore, loadMore);

  return (
    <div className="feed-page news-page" style={tint ? { "--collection-tint": tint } : undefined}>
      <NewsPageHeader
        newsConfigured={newsConfigured}
        highlightedOnly={highlightedOnly}
        onSelectFilter={setHighlightedOnly}
      />
      <NewsPageBody
        newsConfigured={newsConfigured}
        canManageServer={canManageServer}
        loading={loading}
        articlesCount={articles.length}
        lead={lead}
        shelf={shelf}
        groups={groups}
        error={error}
        refreshWarning={refreshWarning}
        highlightedOnly={highlightedOnly}
        hasMore={hasMore}
        loadingMore={loadingMore}
        loadMoreRef={loadMoreRef}
        onDisableFeed={onDisableFeed}
      />
    </div>
  );
}
