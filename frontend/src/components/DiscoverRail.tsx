import {
  useId,
  useState,
  useEffect,
  useCallback,
  useRef,
  type CSSProperties,
  type ReactNode,
} from "react";
import { CatalogShelf } from "./CatalogShelf";
import { ChevronLeft, ChevronRight } from "./icons";
import RouteLink from "./RouteLink";
import { matchMediaQuery } from "../utils/browserCapabilities.ts";
import { useMediaQuery } from "../hooks/useMediaQuery.ts";
import TooltipButton from "./TooltipButton";

interface DiscoverRailProps {
  title: string;
  subtitle?: ReactNode;
  mobileTitle?: string;
  viewAllTo?: string;
  afterTitle?: ReactNode;
  headerActions?: ReactNode;
  children?: ReactNode;
  className?: string;
  headerClassName?: string;
  style?: CSSProperties;
  footer?: ReactNode;
}

export function DiscoverRail({
  title,
  subtitle,
  mobileTitle,
  viewAllTo,
  afterTitle,
  headerActions,
  children,
  className = "",
  headerClassName = "",
  style,
  footer,
}: DiscoverRailProps) {
  const headingId = useId();
  const scrollRef = useRef<HTMLDivElement>(null);
  const usesTouchScrolling = useMediaQuery("(pointer: coarse)");
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const updateScrollState = useCallback(() => {
    const node = scrollRef.current;
    if (!node) return;
    const maxScrollLeft = Math.max(node.scrollWidth - node.clientWidth, 0);
    setCanScrollLeft(node.scrollLeft > 2);
    setCanScrollRight(node.scrollLeft < maxScrollLeft - 2);
  }, []);

  const scrollByAmount = useCallback((direction: number) => {
    if (!scrollRef.current) return;
    const width = scrollRef.current.clientWidth;
    const reduceMotion = matchMediaQuery("(prefers-reduced-motion: reduce)")?.matches;
    scrollRef.current.scrollBy({
      left: direction * Math.max(width * 0.85, 280),
      behavior: reduceMotion ? "auto" : "smooth",
    });
  }, []);

  useEffect(() => {
    const node = scrollRef.current;
    if (!node || usesTouchScrolling) return undefined;
    node.addEventListener("scroll", updateScrollState, { passive: true });
    if (typeof ResizeObserver === "undefined") {
      updateScrollState();
      return () => {
        node.removeEventListener("scroll", updateScrollState);
      };
    }
    const observer = new ResizeObserver(updateScrollState);
    observer.observe(node);
    return () => {
      node.removeEventListener("scroll", updateScrollState);
      observer.disconnect();
    };
  }, [children, footer, updateScrollState, usesTouchScrolling]);

  const titleText = mobileTitle ? (
    <>
      <span className="artist-section-title--discover-mobile">{mobileTitle}</span>
      <span className="artist-section-title--discover-desktop">{title}</span>
    </>
  ) : (
    title
  );
  const showScrollButtons = !usesTouchScrolling && (canScrollLeft || canScrollRight);

  return (
    <section
      className={`artist-discover-rail ${className}`}
      style={style}
      aria-labelledby={headingId}
    >
      <div className={`artist-discover-rail__header ${headerClassName}`}>
        <div className="artist-discover-rail__title-group">
          <h2 id={headingId} className="artist-section-title--discover">
            {viewAllTo ? (
              <RouteLink to={viewAllTo} className="artist-discover-rail__title-link">
                {titleText}
              </RouteLink>
            ) : (
              titleText
            )}
          </h2>
          {subtitle ? <p className="artist-discover-rail__subtitle">{subtitle}</p> : null}
          {afterTitle}
        </div>
        <div className="artist-discover-rail__actions">
          {headerActions}
          {viewAllTo ? (
            <RouteLink to={viewAllTo} className="section-show-all" aria-hidden="true" tabIndex={-1}>
              Show all
            </RouteLink>
          ) : null}
          {showScrollButtons ? (
            <div
              className="artist-discover-rail__scroll"
              role="group"
              aria-label={`Scroll ${title}`}
            >
              <TooltipButton
                type="button"
                onClick={() => scrollByAmount(-1)}
                className="artist-discover-rail__scroll-button"
                label="Previous"
                disabled={!canScrollLeft}
              >
                <ChevronLeft aria-hidden="true" />
              </TooltipButton>
              <TooltipButton
                type="button"
                onClick={() => scrollByAmount(1)}
                className="artist-discover-rail__scroll-button"
                label="Next"
                disabled={!canScrollRight}
              >
                <ChevronRight aria-hidden="true" />
              </TooltipButton>
            </div>
          ) : null}
        </div>
      </div>
      <CatalogShelf ref={scrollRef}>{children}</CatalogShelf>
      {footer}
    </section>
  );
}
