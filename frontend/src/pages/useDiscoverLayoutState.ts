import { useCallback, useEffect, useMemo, useState } from "react";
import type { DiscoverSection, DiscoverUserId } from "../utils/discoverUtils";
import { getApiErrorText } from "../utils/api/errors.ts";

interface DiscoverLayoutResponse {
  layout?: unknown;
}

export function useDiscoverLayoutState({
  defaultSections,
  userId,
  hasInitialServerLayout = false,
  initialServerLayout = null,
  normalizeLayout,
  readStoredLayout,
  writeStoredLayout,
  loadServerLayout,
  saveServerLayout,
  showSuccess,
  showError,
}: {
  defaultSections: DiscoverSection[];
  userId: DiscoverUserId;
  hasInitialServerLayout?: boolean;
  initialServerLayout?: unknown;
  normalizeLayout: (value: unknown) => DiscoverSection[] | null;
  readStoredLayout: (userId: DiscoverUserId) => DiscoverSection[] | null;
  writeStoredLayout: (layout: DiscoverSection[], userId: DiscoverUserId) => void;
  loadServerLayout: () => Promise<DiscoverLayoutResponse | null | undefined>;
  saveServerLayout: (
    layout: DiscoverSection[],
  ) => Promise<DiscoverLayoutResponse | null | undefined>;
  showSuccess: (message: string) => unknown;
  showError: (message: string) => unknown;
}) {
  const getDefaultSections = useCallback(
    () => defaultSections.map((item) => ({ ...item })),
    [defaultSections],
  );
  const initialNormalized = useMemo(
    () => (initialServerLayout ? normalizeLayout(initialServerLayout) : null),
    [initialServerLayout, normalizeLayout],
  );
  const [discoverSections, setDiscoverSections] = useState(
    () => initialNormalized || readStoredLayout(userId) || getDefaultSections(),
  );
  const [draftSections, setDraftSections] = useState(getDefaultSections);
  const [showDiscoverModal, setShowDiscoverModal] = useState(false);
  const [isSavingDiscoverLayout, setIsSavingDiscoverLayout] = useState(false);
  const [seededUserId] = useState(() => (hasInitialServerLayout ? userId : undefined));
  const [prevUserId, setPrevUserId] = useState(userId);
  if (prevUserId !== userId) {
    setPrevUserId(userId);
    if (!(hasInitialServerLayout && userId === seededUserId)) {
      const stored = readStoredLayout(userId);
      setDiscoverSections(stored || getDefaultSections());
    }
  }

  useEffect(() => {
    if (hasInitialServerLayout && userId === seededUserId && initialNormalized) {
      writeStoredLayout(initialNormalized, userId);
    }
  }, [hasInitialServerLayout, initialNormalized, seededUserId, userId, writeStoredLayout]);

  useEffect(() => {
    if (!userId || (hasInitialServerLayout && userId === seededUserId)) return;
    let cancelled = false;
    const loadDiscoverLayout = async () => {
      try {
        const response = await loadServerLayout();
        if (cancelled) return;
        const serverLayout = normalizeLayout(response?.layout);
        if (serverLayout) {
          setDiscoverSections(serverLayout);
          writeStoredLayout(serverLayout, userId);
        }
      } catch {
        const localLayout = readStoredLayout(userId);
        if (!cancelled) {
          setDiscoverSections(localLayout || getDefaultSections());
        }
      }
    };
    loadDiscoverLayout();
    return () => {
      cancelled = true;
    };
  }, [
    getDefaultSections,
    hasInitialServerLayout,
    loadServerLayout,
    normalizeLayout,
    readStoredLayout,
    seededUserId,
    userId,
    writeStoredLayout,
  ]);

  const saveDiscoverLayout = useCallback(
    (layout: DiscoverSection[]) => {
      const nextLayout = layout.map((item) => ({ ...item }));
      setIsSavingDiscoverLayout(true);
      return saveServerLayout(nextLayout)
        .then((response) => {
          const savedLayout = normalizeLayout(response?.layout) || nextLayout;
          setDiscoverSections(savedLayout);
          writeStoredLayout(savedLayout, userId);
          showSuccess("Discover layout saved");
          setShowDiscoverModal(false);
          return savedLayout;
        })
        .catch((err: unknown) => {
          showError(getApiErrorText(err, "message") || "Failed to save discover layout");
          throw err;
        })
        .finally(() => {
          setIsSavingDiscoverLayout(false);
        });
    },
    [normalizeLayout, saveServerLayout, showError, showSuccess, userId, writeStoredLayout],
  );

  return {
    discoverSections,
    draftSections,
    setDraftSections,
    showDiscoverModal,
    setShowDiscoverModal,
    isSavingDiscoverLayout,
    saveDiscoverLayout,
  };
}
