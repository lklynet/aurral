import { useEffect, useRef } from "react";

// The new version of the server comes with its own web app.
export function useReloadAfterUpdate(state: "available" | "updating" | "failed" | undefined) {
  const wasUpdating = useRef(false);
  useEffect(() => {
    if (wasUpdating.current && state !== "updating" && state !== "failed") {
      window.location.reload();
    }
    wasUpdating.current = state === "updating";
  }, [state]);
}
