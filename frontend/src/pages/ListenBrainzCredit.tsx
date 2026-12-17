import TooltipButton from "../components/TooltipButton";
import { useQuery } from "@tanstack/react-query";
import { SettingsLink } from "../navigation/settingsRoute";
import { useAuth } from "../contexts/AuthContext";
import { listeningHistoryQueryOptions } from "../queryOptions";
import listenBrainz from "../../images/logos/listenbrainz-color.svg";
import { ChevronDown, X } from "../components/icons";
import "./ListenBrainzCredit.css";

export function ListenBrainzCredit({ open, toggle }: { open: boolean; toggle: () => void }) {
  return (
    <button type="button" className="listenbrainz-credit" aria-expanded={open} onClick={toggle}>
      <img src={listenBrainz} alt="" width="15" height="17" />
      Made with ListenBrainz <ChevronDown aria-hidden="true" />
    </button>
  );
}
export function ListenBrainzDetails({ artist, close }: { artist: string; close: () => void }) {
  const { user } = useAuth();
  const { data } = useQuery(listeningHistoryQueryOptions(user?.id));
  return (
    <div className="listenbrainz-credit__details">
      <TooltipButton
        label="Close"
        className="btn btn-ghost btn-sm"
        aria-label="Close"
        onClick={close}
      >
        <X aria-hidden="true" />
      </TooltipButton>
      <strong>How we picked these songs</strong>
      <p>
        Aurral uses public ListenBrainz data to find songs {artist} fans come back to. Sharing your
        plays can help other listeners discover music too.
      </p>
      <SettingsLink to="listening/listenbrainz" className="btn btn-primary btn-sm">
        {data?.listenbrainz ? "Manage" : "Set up"} ListenBrainz
      </SettingsLink>
      <a href="https://listenbrainz.org/about/" target="_blank" rel="noreferrer">
        How it works ↗
      </a>
    </div>
  );
}
