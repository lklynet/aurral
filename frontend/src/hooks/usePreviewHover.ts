import { useEffect, useRef, type PointerEvent } from "react";
import { useAuth } from "../contexts/AuthContext";
import { useLounge } from "../contexts/LoungeContext";
import type { QueueTrack } from "../utils/audioQueue.ts";
import { preparePreview } from "../utils/previewPlayback.ts";

export function usePreviewHover() {
  const { hasFeature } = useAuth();
  const { lounge } = useLounge();
  const enabled = !lounge && hasFeature("fullPreviews");
  const pending = useRef<AbortController | null>(null);
  const cancel = () => pending.current?.abort();
  useEffect(() => cancel, []);

  return (
    target: QueueTrack | (() => QueueTrack) | undefined,
    { active, disabled, loading }: { active?: boolean; disabled?: boolean; loading?: boolean },
  ) => {
    if (!enabled || !target || active || disabled || loading) return;
    if (typeof target !== "function" && !target.isPreview) return;
    return {
      onPointerEnter(event: PointerEvent) {
        if (event.pointerType === "touch") return;
        cancel();
        const controller = new AbortController();
        pending.current = controller;
        const timer = window.setTimeout(
          () =>
            void preparePreview(
              typeof target === "function" ? target() : target,
              "resolve",
              controller.signal,
            ),
          350,
        );
        controller.signal.addEventListener("abort", () => window.clearTimeout(timer), {
          once: true,
        });
      },
      onPointerLeave: cancel,
      onPointerDown: cancel,
    };
  };
}
