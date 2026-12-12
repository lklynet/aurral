import { Shuffle } from "./icons";
import { playbackAction } from "./playbackAction";
import { DotLoader } from "./DotLoader";
import { lazy, Suspense, useState, type ReactNode } from "react";
import TooltipButton from "./TooltipButton";
import { useAfterPaint } from "../hooks/useAfterPaint.ts";
import { useSharedArtworkStyle } from "../navigation/viewTransitions.ts";

const ArtworkTint = lazy(() => import("./ArtworkTint.tsx"));

export function CollectionPage({
  tintSrc,
  className = "",
  children,
}: {
  tintSrc?: string | null;
  className?: string;
  children?: ReactNode;
}) {
  const afterPaint = useAfterPaint();
  const [tint, setTint] = useState<string | null>(null);
  return (
    <div
      className={`library-page native-library-page collection-page${className ? ` ${className}` : ""}`}
      style={tintSrc && tint ? { "--collection-tint": tint } : undefined}
    >
      {afterPaint && tintSrc ? (
        <Suspense fallback={null}>
          <ArtworkTint src={tintSrc} onTint={setTint} />
        </Suspense>
      ) : null}
      <div className="native-library-content">
        <div className="native-library-detail">{children}</div>
      </div>
    </div>
  );
}

interface CollectionPlayButtonsProps {
  label: string;
  previewOnly?: boolean;
  loading?: boolean;
  disabled?: boolean;
  isPlaying: boolean;
  isShuffleEnabled?: boolean;
  onPlay?: () => void;
  onShuffle?: () => void;
}

export function CollectionPlayButtons({
  label,
  previewOnly = false,
  loading = false,
  disabled,
  isPlaying,
  isShuffleEnabled,
  onPlay,
  onShuffle,
}: CollectionPlayButtonsProps) {
  const { Icon, label: action } = playbackAction({ playing: isPlaying, previewOnly });
  const shuffleLabel = previewOnly ? `Shuffle previews from ${label}` : `Shuffle ${label}`;
  return (
    <>
      <button
        type="button"
        className="native-library-page-play"
        onClick={onPlay}
        disabled={disabled}
        aria-label={`${action} ${label}`}
        aria-busy={loading || undefined}
      >
        {loading ? <DotLoader size="sm" label={null} /> : <Icon aria-hidden="true" />}
        {action}
      </button>
      {onShuffle ? (
        <TooltipButton
          className={`native-library-favorite collection-header__shuffle${isShuffleEnabled ? " is-active" : ""}`}
          onClick={onShuffle}
          disabled={disabled}
          label={shuffleLabel}
          aria-label={shuffleLabel}
        >
          <Shuffle aria-hidden="true" />
        </TooltipButton>
      ) : null}
    </>
  );
}

interface CollectionHeaderProps {
  cover: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  meta?: ReactNode;
  status?: ReactNode;
  actions?: ReactNode;
  corner?: ReactNode;
  embedded?: boolean;
}

export function CollectionHeader({
  cover,
  title,
  subtitle,
  meta,
  status,
  actions,
  corner,
  embedded = false,
}: CollectionHeaderProps) {
  const artworkStyle = useSharedArtworkStyle();
  const Title = embedded ? "h2" : "h1";
  const coverProps = embedded ? { "data-artwork": "" } : { style: artworkStyle };
  const subtitleNode =
    typeof subtitle === "string" ? (
      <p className="collection-header__description">{subtitle}</p>
    ) : (
      subtitle && <div className="collection-header__subtitle">{subtitle}</div>
    );
  return (
    <header
      className={`native-library-detail__hero collection-header${embedded ? " collection-header--embedded" : ""}`}
      data-artwork-scope={embedded ? "" : undefined}
    >
      {corner ? <div className="collection-header__corner">{corner}</div> : null}
      <div className="native-library-detail__cover" {...coverProps}>
        {cover}
      </div>
      <div className="native-library-detail__body">
        <Title className="collection-header__title">{title}</Title>
        {subtitleNode}
        {meta ? <p className="native-library-detail__meta">{meta}</p> : null}
        {status}
        {actions ? <div className="native-library-detail__actions">{actions}</div> : null}
      </div>
    </header>
  );
}
