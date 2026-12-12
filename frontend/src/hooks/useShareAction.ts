import { Share } from "../components/icons";
import type { LibraryMenuItem } from "../components/LibraryItemMenu";
import type { ShareItem } from "../utils/shareLink";
import { useShareContext } from "../contexts/ShareContext";

export function useShareAction() {
  return useShareContext().openShare;
}

export function useLibraryShareAction() {
  return useShareContext().openShare;
}

export function useShareMenuItem() {
  const share = useShareAction();
  return (item: ShareItem, label: string): LibraryMenuItem => ({
    id: "share",
    label: "Share",
    icon: Share,
    onSelect: () => share(item, label),
  });
}
