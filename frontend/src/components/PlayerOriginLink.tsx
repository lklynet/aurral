import type { MouseEvent, ReactNode } from "react";
import { Link } from "react-router";
import { useAudioQueue } from "../contexts/audioQueueContext";
import { withTrackParam } from "../utils/audioQueue";

type PlayerOriginLinkProps = {
  className?: string;
  cover?: boolean;
  onClick?: () => void;
  onContextMenu?: (event: MouseEvent<HTMLElement>) => void;
  children: ReactNode;
};

export default function PlayerOriginLink({
  className,
  cover = false,
  onClick,
  onContextMenu,
  children,
}: PlayerOriginLinkProps) {
  const { activeSource, currentTrack } = useAudioQueue();
  const origin = activeSource?.href;
  if (origin) {
    return (
      <Link
        to={currentTrack?.id != null ? withTrackParam(origin, currentTrack.id) : origin}
        className={className}
        onClick={onClick}
        onContextMenu={onContextMenu}
        {...(cover && { tabIndex: -1, "aria-hidden": true })}
      >
        {children}
      </Link>
    );
  }
  if (cover) {
    return (
      <span className={className} aria-hidden="true" onContextMenu={onContextMenu}>
        {children}
      </span>
    );
  }
  return onContextMenu ? <span onContextMenu={onContextMenu}>{children}</span> : children;
}
