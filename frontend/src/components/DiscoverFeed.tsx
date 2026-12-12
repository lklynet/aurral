import { type ReactNode } from "react";
import type { DiscoverFeedStyle } from "../../../lib/discoverLayout.ts";
import { formatDate } from "../utils/dateTime.ts";
import {
  formatDistance,
  formatShowDate,
  formatShowTime,
  getEventUrl,
  getShowDay,
  titleNamesArtists,
  type NearbyShow,
} from "../utils/shows.ts";
import ArtworkImage from "./ArtworkImage";
import { Music } from "./icons";

const joinMeta = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(" · ");

function FeedTile({
  feedStyle,
  href,
  label,
  image,
  round = false,
  title,
  meta,
  leading,
  trailing,
  overlay,
}: {
  feedStyle: DiscoverFeedStyle;
  href: string;
  label: string;
  image: string;
  round?: boolean;
  title: string;
  meta: ReactNode;
  leading?: ReactNode;
  trailing?: ReactNode;
  overlay?: ReactNode;
}) {
  const content = (
    <>
      {leading}
      <span className={`discover-feed-tile__art${round ? " discover-feed-tile__art--round" : ""}`}>
        {image ? <ArtworkImage src={image} alt="" loading="lazy" /> : <Music aria-hidden />}
        {overlay ? <span className="discover-feed-tile__overlay">{overlay}</span> : null}
      </span>
      <span className="discover-feed-tile__text">
        <span className="discover-feed-tile__title">{title}</span>
        <span className="discover-feed-tile__meta">{meta}</span>
      </span>
      {trailing}
    </>
  );

  return (
    <article className={`discover-feed-tile discover-feed-tile--${feedStyle}`}>
      {href ? (
        <a
          className="discover-feed-tile__body"
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={label}
        >
          {content}
        </a>
      ) : (
        <div className="discover-feed-tile__body">{content}</div>
      )}
    </article>
  );
}

function formatShowPlace(show: NearbyShow) {
  if (show.venueName && show.city) return `${show.venueName}, ${show.city}`;
  return show.venueName || show.city;
}

export function ShowFeedTile({
  show,
  feedStyle,
}: {
  show: NearbyShow;
  feedStyle: DiscoverFeedStyle;
}) {
  const artistNames = (show.artistNames || []).filter(Boolean);
  const eventLabel = show.eventName || artistNames.join(", ") || "Upcoming show";
  const day = getShowDay(show);
  const distance = formatDistance(show.distance);
  const place = formatShowPlace(show);
  const datePart = (options: Intl.DateTimeFormatOptions) =>
    day ? day.toLocaleDateString(undefined, options) : null;
  const date = day ? formatDate(day, { month: "short", day: "numeric" }) : null;

  const layouts = {
    list: {
      meta: joinMeta(place, datePart({ weekday: "short" }), formatShowTime(show.time)),
      leading: day ? (
        <span className="discover-feed-tile__date">
          <span className="discover-feed-tile__day">{day.getDate()}</span>
          <span className="discover-feed-tile__month">{datePart({ month: "short" })}</span>
        </span>
      ) : null,
      trailing: distance ? <span className="discover-feed-tile__trailing">{distance}</span> : null,
    },
    square: {
      meta: joinMeta(datePart({ weekday: "short" }), date, show.city),
    },
    wide: {
      meta: joinMeta(show.venueName || show.city, distance),
      overlay: date,
    },
  } satisfies Record<
    DiscoverFeedStyle,
    { meta: string; leading?: ReactNode; trailing?: ReactNode; overlay?: ReactNode }
  >;

  return (
    <FeedTile
      feedStyle={feedStyle}
      href={getEventUrl(show.url)}
      label={`Open tickets for ${eventLabel}`}
      image={show.image || ""}
      round={feedStyle === "list"}
      title={artistNames.join(", ") || eventLabel}
      {...layouts[feedStyle]}
    />
  );
}

function FeedLead({
  href,
  image,
  title,
  children,
}: {
  href: string;
  image: string;
  title: string;
  children: ReactNode;
}) {
  const art = image ? <ArtworkImage src={image} alt="" /> : <Music aria-hidden />;
  const linkProps = { href, target: "_blank", rel: "noopener noreferrer" };
  return (
    <article className="feed-lead">
      {href ? (
        <a className="feed-lead__art" {...linkProps} tabIndex={-1} aria-hidden="true">
          {art}
        </a>
      ) : (
        <span className="feed-lead__art">{art}</span>
      )}
      <div className="feed-lead__body">
        <h2 className="feed-lead__title">{href ? <a {...linkProps}>{title}</a> : title}</h2>
        {children}
      </div>
    </article>
  );
}

export function ShowLead({ show }: { show: NearbyShow }) {
  const artistNames = (show.artistNames || []).filter(Boolean);
  const title = show.eventName || artistNames.join(", ") || "Upcoming show";
  const href = getEventUrl(show.url);
  const place = [show.city, show.region].filter(Boolean).join(", ");
  return (
    <FeedLead href={href} image={show.image || ""} title={title}>
      {titleNamesArtists(title, artistNames) ? null : (
        <p className="feed-lead__meta">{artistNames.join(", ")}</p>
      )}
      <p className="feed-lead__meta">{formatShowDate(show)}</p>
      <p className="feed-lead__meta">
        {joinMeta(show.venueName, place, formatDistance(show.distance))}
      </p>
      {href ? (
        <a
          className="btn btn-primary feed-lead__action"
          href={href}
          target="_blank"
          rel="noopener noreferrer"
        >
          Get tickets
        </a>
      ) : null}
    </FeedLead>
  );
}
