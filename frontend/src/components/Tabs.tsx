import { useLayoutEffect, useRef } from "react";
import { moveRovingFocus } from "../utils/rovingFocus.ts";

type TabsProps<T extends string> = {
  label: string;
  tabs: readonly { id: T; label: string; count?: number }[];
  value: T;
  onChange: (id: T) => void;
  variant?: "heading";
  disabled?: boolean;
  panelId?: string;
};

export function Tabs<T extends string>({
  label,
  tabs,
  value,
  onChange,
  variant,
  disabled,
  panelId,
}: TabsProps<T>) {
  const listRef = useRef<HTMLDivElement>(null);
  const focusableId = tabs.some((tab) => tab.id === value) ? value : tabs[0]?.id;

  useLayoutEffect(() => {
    const list = listRef.current;
    const active = list?.querySelector('[aria-selected="true"]')?.getBoundingClientRect();
    if (!list || !active) return;
    const bounds = list.getBoundingClientRect();
    if (active.left < bounds.left) list.scrollLeft -= bounds.left - active.left;
    else if (active.right > bounds.right) list.scrollLeft += active.right - bounds.right;
  }, [value]);

  return (
    <div
      ref={listRef}
      className={`artist-tabs${variant ? ` artist-tabs--${variant}` : ""}`}
      role="tablist"
      aria-label={label}
      onKeyDown={(event) => {
        const items = [
          ...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
        ];
        const current = items.find((item) => item === document.activeElement);
        moveRovingFocus(event, items, current, "horizontal");
      }}
    >
      {tabs.map((tab) => {
        const active = tab.id === value;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={panelId ? tabId(panelId, tab.id) : undefined}
            aria-controls={panelId}
            aria-selected={active}
            tabIndex={tab.id === focusableId ? 0 : -1}
            disabled={disabled}
            className={`artist-tab${active ? " is-active" : ""}`}
            onClick={() => onChange(tab.id)}
          >
            {tab.label}
            {tab.count === undefined ? null : (
              <span className="artist-tab__count">{tab.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export const tabId = (panelId: string, id: string) => `${panelId}-${id}`;
