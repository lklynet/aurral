import { GUEST } from "../utils/server.ts";
import { catalogPath, shareLink } from "../utils/shareLink.ts";
import { useToast } from "./ToastContext.tsx";
import { createContext, lazy, Suspense, useCallback, useContext, useMemo, useState } from "react";
import type { ComponentProps, ReactNode } from "react";
import type { ShareModal as ShareModalType } from "../components/ShareModal";
import type { ShareItem } from "../utils/shareLink";

const ShareModal = lazy(() =>
  import("../components/ShareModal").then((module) => ({ default: module.ShareModal })),
);

type ShareContextValue = { openShare: (item: ShareItem, label?: string) => void };

const ShareContext = createContext<ShareContextValue | null>(null);

export function ShareProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<ComponentProps<typeof ShareModalType>["request"]>(null);
  const { showError, showSuccess } = useToast();
  const openShare = useCallback(
    (item: ShareItem, label?: string) => {
      if (!GUEST) return setRequest({ item, label });
      const path = catalogPath(item);
      if (!path) return showError("No public link available");
      void shareLink(new URL(path, window.location.origin).href, label ?? "Aurral")
        .then((result) => {
          if (result === "copied") showSuccess("Link copied");
        })
        .catch(() => showError("Couldn’t copy the link"));
    },
    [showError, showSuccess],
  );
  const close = useCallback(() => setRequest(null), []);
  const value = useMemo(() => ({ openShare }), [openShare]);

  return (
    <ShareContext.Provider value={value}>
      {children}
      {request ? (
        <Suspense fallback={null}>
          <ShareModal request={request} onClose={close} />
        </Suspense>
      ) : null}
    </ShareContext.Provider>
  );
}

export function useShareContext() {
  const context = useContext(ShareContext);
  if (context === null) {
    throw new Error("useShareContext must be used within a ShareProvider");
  }
  return context;
}
