import type { UniqueIdentifier } from "@dnd-kit/core";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { ComponentType, CSSProperties, ReactNode } from "react";
import { GripVertical } from "./icons";
import { SortableList } from "./SortableList";

export type TrackRowDrag = {
  ref: (node: HTMLElement | null) => void;
  style: CSSProperties;
  dragging: boolean;
  handle: ReactNode;
};

export type SortableTrackRowComponent = ComponentType<{
  id: string | number;
  title: string;
  children: (drag: TrackRowDrag) => ReactNode;
}>;

function SortableTrackRow({
  id,
  title,
  children,
}: {
  id: string | number;
  title: string;
  children: (drag: TrackRowDrag) => ReactNode;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });
  return children({
    ref: setNodeRef,
    style: { transform: CSS.Transform.toString(transform), transition },
    dragging: isDragging,
    handle: (
      <button
        type="button"
        ref={setActivatorNodeRef}
        data-drag-handle
        className="native-library-track__grip"
        aria-label={`Reorder ${title}`}
        {...attributes}
        {...listeners}
      >
        <GripVertical aria-hidden="true" />
      </button>
    ),
  });
}

export default function SortableTrackList({
  ids,
  titleOf,
  onReorder,
  overlay,
  onPickUp,
  children,
}: {
  ids: UniqueIdentifier[];
  titleOf: (id: UniqueIdentifier) => string;
  onReorder: (keys: UniqueIdentifier[]) => void;
  overlay: (id: UniqueIdentifier) => ReactNode;
  onPickUp?: (id: UniqueIdentifier) => void;
  children: (SortableRow: SortableTrackRowComponent) => ReactNode;
}) {
  return (
    <SortableList
      ids={ids}
      titleOf={titleOf}
      onReorder={onReorder}
      overlay={overlay}
      onPickUp={onPickUp}
    >
      {children(SortableTrackRow)}
    </SortableList>
  );
}
