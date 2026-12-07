import { useEffect, useSyncExternalStore } from "react";
import { ArrowLeft, ArrowRight } from "./icons";
import TooltipButton from "./TooltipButton";

const subscribe = (onChange: () => void) => {
  navigation.addEventListener("currententrychange", onChange);
  return () => navigation.removeEventListener("currententrychange", onChange);
};

const keyStep = (event: KeyboardEvent, isMac: boolean) => {
  const modifier = isMac ? event.metaKey : event.altKey;
  const others = isMac ? event.altKey || event.ctrlKey : event.metaKey || event.ctrlKey;
  if (!modifier || others || event.shiftKey) return 0;
  const [back, forward] = isMac ? ["[", "]"] : ["ArrowLeft", "ArrowRight"];
  if (event.key === back) return -1;
  if (event.key === forward) return 1;
  return 0;
};

const MOUSE_STEPS: Record<number, number> = { 3: -1, 4: 1 };

export default function DesktopHistoryButtons({ platform }: { platform: string }) {
  const canGoBack = useSyncExternalStore(subscribe, () => navigation.canGoBack);
  const canGoForward = useSyncExternalStore(subscribe, () => navigation.canGoForward);
  const isMac = platform === "darwin";

  useEffect(() => {
    const go = (event: Event, step: number | undefined) => {
      if (!step) return;
      event.preventDefault();
      window.history.go(step);
    };
    const onKeyDown = (event: KeyboardEvent) => go(event, keyStep(event, isMac));
    const onMouseUp = (event: MouseEvent) => go(event, MOUSE_STEPS[event.button]);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [isMac]);

  return (
    <div className="sidebar-history">
      <TooltipButton
        label="Back"
        className="app-nav-toggle"
        disabled={!canGoBack}
        onClick={() => window.history.back()}
      >
        <ArrowLeft aria-hidden="true" />
      </TooltipButton>
      <TooltipButton
        label="Forward"
        className="app-nav-toggle"
        disabled={!canGoForward}
        onClick={() => window.history.forward()}
      >
        <ArrowRight aria-hidden="true" />
      </TooltipButton>
    </div>
  );
}
