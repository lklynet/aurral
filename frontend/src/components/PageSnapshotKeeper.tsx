import { Component, type RefObject } from "react";
import { keepPageSnapshot } from "../navigation/pageSnapshots.ts";

interface PageSnapshotKeeperProps {
  pageKey: string;
  pageRef: RefObject<HTMLElement | null>;
  enabled: boolean;
}

/** A class because only getSnapshotBeforeUpdate still sees the page that is about to go. */
export class PageSnapshotKeeper extends Component<PageSnapshotKeeperProps> {
  override getSnapshotBeforeUpdate(previous: PageSnapshotKeeperProps) {
    const { enabled, pageKey, pageRef } = this.props;
    if (enabled && previous.pageKey !== pageKey && pageRef.current) {
      keepPageSnapshot(previous.pageKey, pageRef.current);
    }
    return null;
  }

  override componentDidUpdate() {}

  override render() {
    return null;
  }
}
