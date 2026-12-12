import "./PluginLinksDialog.css";
import { useId } from "react";
import { useModalDialog } from "../hooks/useModalDialog";
import type { PluginLinks } from "../hooks/usePluginActions";
import ArtistImage from "./ArtistImage";
import { ExternalLink, X } from "./icons";
import { ModalBackdrop } from "./ModalBackdrop";
import RelativeTime from "./RelativeTime";
import TooltipButton from "./TooltipButton";

export default function PluginLinksDialog({
  result,
  onClose,
}: {
  result: PluginLinks;
  onClose: () => void;
}) {
  const title = useId();
  const { dialogRef, handleBackdropClick } = useModalDialog({ open: true, onClose });
  return (
    <ModalBackdrop onClick={handleBackdropClick}>
      <div
        ref={dialogRef}
        className="artist-modal plugin-links"
        role="dialog"
        aria-modal="true"
        aria-labelledby={title}
      >
        <div className="artist-modal__header">
          {result.artistMbid && (
            <ArtistImage
              mbid={result.artistMbid}
              className="plugin-links__portrait"
              alt=""
              isInLibrary
            />
          )}
          <h2 className="artist-modal__title" id={title}>
            {result.message}
          </h2>
          <TooltipButton
            label="Close"
            aria-label="Close"
            className="btn btn-ghost btn-icon"
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </TooltipButton>
        </div>
        {result.links.map(({ title, url, subtitle, timestamp }) => (
          <a key={url} href={url} target="_blank" rel="noopener noreferrer">
            <span>
              {title}
              {(subtitle || timestamp != null) && (
                <small>
                  {subtitle}
                  {subtitle && timestamp != null && " · "}
                  {timestamp != null && <RelativeTime value={timestamp} />}
                </small>
              )}
            </span>
            <ExternalLink aria-hidden="true" />
          </a>
        ))}
      </div>
    </ModalBackdrop>
  );
}
