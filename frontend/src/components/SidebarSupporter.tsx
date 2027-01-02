import { useId, useRef } from "react";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { useConnectOffer } from "../hooks/useConnectOffer.ts";
import { useConnectTrial } from "../hooks/useConnectTrial.ts";
import { supporterCheckoutUrl, useSupporter, useUpdateSupporter } from "../hooks/useSupporter";
import { SettingsLink } from "../navigation/settingsRoute";
import { ConnectTrialNotice } from "./ConnectTrialNotice";
import TooltipButton from "./TooltipButton";
import { Globe, Info, X } from "./icons";
import "./SidebarSupporter.css";

export function MobileSupporter({ onClose }: { onClose: () => void }) {
  const { data } = useSupporter();
  const { user } = useAuth();
  const trial = useConnectTrial();
  if (trial) return <ConnectTrialNotice trial={trial} onOpen={onClose} />;
  if (data?.supporter) {
    const label = (
      <>
        <span aria-hidden="true" className="app-profile-menu__record" />
        Aurral Supporter
      </>
    );
    return user?.role === "admin" ? (
      <SettingsLink to="system" group="About" className="sidebar-supporter" onClick={onClose}>
        {label}
      </SettingsLink>
    ) : (
      <span className="sidebar-supporter">{label}</span>
    );
  }
  return data?.showPrompt ? <SupporterPrompt onOpen={onClose} /> : null;
}

function PromptLink({
  offerConnect,
  title,
  onOpen,
}: {
  offerConnect: boolean;
  title: string;
  onOpen?: () => void;
}) {
  if (offerConnect) {
    return (
      <SettingsLink to="connect" className="supporter-prompt__link" onClick={onOpen}>
        <strong>{title}</strong>
        <span>Connect · 14 days free</span>
      </SettingsLink>
    );
  }
  return (
    <a
      className="supporter-prompt__link"
      href={supporterCheckoutUrl ?? undefined}
      target="_blank"
      rel="noopener noreferrer"
    >
      <strong>{title}</strong>
      <span>Lifetime key · $25</span>
    </a>
  );
}

function PromptPitch({
  offerConnect,
  onHide,
  onOpen,
}: {
  offerConnect: boolean;
  onHide: () => void;
  onOpen?: () => void;
}) {
  if (offerConnect) {
    return (
      <>
        <p>
          Aurral Connect plays your music on your phone, anywhere, with no router setup. It covers
          everyone on your server and can back it up every night.
        </p>
        <p>
          14 days free, no card. Then $5/month or $50/year, which helps me keep building Aurral.
        </p>
        <SettingsLink
          to="connect"
          className="btn btn-primary btn--full"
          onClick={() => {
            onHide();
            onOpen?.();
          }}
        >
          Set up Connect
        </SettingsLink>
      </>
    );
  }
  return (
    <>
      <p>
        If Aurral is part of your daily rotation, buying a key helps me pay for servers and keep
        building the app.
      </p>
      <p>Every feature stays free. Your key gives everyone on your server a gold record.</p>
      <a
        className="btn btn-primary btn--full"
        href={supporterCheckoutUrl ?? undefined}
        target="_blank"
        rel="noopener noreferrer"
        onClick={onHide}
      >
        Buy Aurral for $25
      </a>
    </>
  );
}

export function SupporterPrompt({
  compact = false,
  onOpen,
}: {
  compact?: boolean;
  onOpen?: () => void;
}) {
  const panelId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLDivElement>(null);
  const { showError } = useToast();
  const save = useUpdateSupporter();
  const { offer: offerConnect, loading } = useConnectOffer();

  if (loading || (!offerConnect && !supporterCheckoutUrl)) return null;
  const title = offerConnect ? "Listen anywhere" : "Support Aurral";

  function show() {
    const popup = panel.current;
    const card = trigger.current;
    if (!popup || !card || popup.matches(":popover-open")) return;
    popup.showPopover();
    const bounds = card.getBoundingClientRect();
    const top = bounds.top + (bounds.height - popup.offsetHeight) / 2;
    popup.style.top =
      Math.max(8, Math.min(top, window.innerHeight - popup.offsetHeight - 8)) + "px";
  }

  function dismiss(reminder: "later" | "never") {
    save.mutate(
      { reminder },
      { onError: () => showError("Couldn’t save your reminder preference.") },
    );
  }

  return (
    <div
      className="supporter-prompt"
      ref={trigger}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") show();
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== "mouse") return;
        const card = event.currentTarget;
        window.setTimeout(() => {
          if (!card.matches(":hover, :focus-within")) panel.current?.hidePopover();
        }, 250);
      }}
      onFocus={(event) => {
        if (event.target.matches(":focus-visible")) show();
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) panel.current?.hidePopover();
      }}
    >
      {!compact && <PromptLink offerConnect={offerConnect} title={title} onOpen={onOpen} />}
      <TooltipButton
        label={`${title} and reminder options`}
        className="btn btn-ghost btn-icon"
        aria-controls={panelId}
        popoverTarget={panelId}
        popoverTargetAction="show"
        onClick={show}
      >
        {offerConnect ? <Globe aria-hidden="true" /> : <Info aria-hidden="true" />}
      </TooltipButton>
      <div
        id={panelId}
        ref={panel}
        popover="auto"
        role="dialog"
        aria-label={title}
        className="supporter-prompt__panel"
      >
        <div className="supporter-prompt__title">
          <img src={`${import.meta.env.BASE_URL}arralogo.svg`} alt="" />
          <strong>{title}</strong>
          <TooltipButton
            label="Close"
            className="btn btn-ghost btn-icon"
            popoverTarget={panelId}
            popoverTargetAction="hide"
          >
            <X aria-hidden="true" />
          </TooltipButton>
        </div>
        <PromptPitch
          offerConnect={offerConnect}
          onHide={() => panel.current?.hidePopover()}
          onOpen={onOpen}
        />
        <div className="supporter-prompt__actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={save.isPending}
            onClick={() => dismiss("never")}
          >
            Never show again
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={save.isPending}
            onClick={() => dismiss("later")}
          >
            Remind me in 30 days
          </button>
        </div>
      </div>
    </div>
  );
}
