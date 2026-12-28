import { useId, useRef } from "react";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { useConnectTrial } from "../hooks/useConnectTrial.ts";
import { supporterCheckoutUrl, useSupporter, useUpdateSupporter } from "../hooks/useSupporter";
import { SettingsLink } from "../navigation/settingsRoute";
import { ConnectTrialNotice } from "./ConnectTrialNotice";
import TooltipButton from "./TooltipButton";
import { Info, X } from "./icons";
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
  return data?.showPrompt ? <SupporterPrompt /> : null;
}

export function SupporterPrompt({ compact = false }: { compact?: boolean }) {
  const panelId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLDivElement>(null);
  const { showError } = useToast();
  const save = useUpdateSupporter();

  if (!supporterCheckoutUrl) return null;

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
      {!compact && (
        <a
          className="supporter-prompt__link"
          href={supporterCheckoutUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          <strong>Support Aurral</strong>
          <span>Lifetime key · $25</span>
        </a>
      )}
      <TooltipButton
        label="Support Aurral and reminder options"
        className="btn btn-ghost btn-icon"
        aria-controls={panelId}
        popoverTarget={panelId}
        popoverTargetAction="show"
        onClick={show}
      >
        <Info aria-hidden="true" />
      </TooltipButton>
      <div
        id={panelId}
        ref={panel}
        popover="auto"
        role="dialog"
        aria-label="Support Aurral"
        className="supporter-prompt__panel"
      >
        <div className="supporter-prompt__title">
          <img src={`${import.meta.env.BASE_URL}arralogo.svg`} alt="" />
          <strong>Support Aurral</strong>
          <TooltipButton
            label="Close"
            className="btn btn-ghost btn-icon"
            popoverTarget={panelId}
            popoverTargetAction="hide"
          >
            <X aria-hidden="true" />
          </TooltipButton>
        </div>
        <p>
          If Aurral is part of your daily rotation, buying a key helps me pay for servers and keep
          building the app.
        </p>
        <p>Every feature stays free. Your key gives everyone on your server a gold record.</p>
        <a
          className="btn btn-primary btn--full"
          href={supporterCheckoutUrl}
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => panel.current?.hidePopover()}
        >
          Buy Aurral for $25
        </a>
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
