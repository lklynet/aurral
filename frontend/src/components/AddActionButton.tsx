import {
  forwardRef,
  type ComponentPropsWithoutRef,
  type ForwardedRef,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { MoreVertical, Plus, type IconComponent } from "./icons";
import TooltipButton from "./TooltipButton";
import { DotLoader } from "./DotLoader";
import { LibraryItemMenu, type LibraryMenuItem } from "./LibraryItemMenu";

export type AddActionButtonProps = ComponentPropsWithoutRef<"button"> & {
  label?: string | null;
  onAdd?: (event: MouseEvent<HTMLButtonElement>) => void;
  items?: LibraryMenuItem[] | null;
  icon?: IconComponent;
  isLoading?: boolean;
  busy?: boolean;
  loadingLabel?: string | null;
  disabled?: boolean;
  showLabel?: boolean;
  className?: string;
  children?: ReactNode;
  type?: "button" | "submit" | "reset";
};

const keepActivationKeysLocal = (event: KeyboardEvent) => {
  if (event.key === "Enter" || event.key === " ") event.stopPropagation();
};

const ADD_ACTION_DEFAULTS = {
  label: "Add to library" as string | null,
  items: null as LibraryMenuItem[] | null,
  icon: Plus,
  isLoading: false,
  busy: false,
  loadingLabel: null as string | null,
  disabled: false,
  showLabel: false,
  className: "",
  type: "button" as "button" | "submit" | "reset",
};

function buildAddActionModifierClasses(children: ReactNode, showLabel: boolean, className: string) {
  return [
    children ? null : "btn-add-action",
    showLabel && !children ? "btn-add-action--labeled" : null,
    className,
  ]
    .filter(Boolean)
    .join(" ");
}

function resolveAddActionLabel(
  isActive: boolean,
  loadingLabel: string | null,
  title: string | undefined,
  label: string | null,
) {
  if (isActive && loadingLabel) return loadingLabel;
  return title || label || "Add to library";
}

function AddActionIcon({ isActive, Icon }: { isActive: boolean; Icon: IconComponent }) {
  return (
    <span className="btn-add-action__icon">
      {isActive ? <DotLoader size="sm" label={null} /> : <Icon aria-hidden="true" />}
    </span>
  );
}

const AddActionButton = forwardRef(function AddActionButton(
  rawProps: AddActionButtonProps,
  ref: ForwardedRef<HTMLButtonElement>,
) {
  const {
    label,
    onAdd,
    items,
    icon: Icon,
    isLoading,
    busy,
    loadingLabel,
    disabled,
    showLabel,
    className,
    children,
    type,
    ...buttonProps
  } = { ...ADD_ACTION_DEFAULTS, ...rawProps };

  const modifiers = buildAddActionModifierClasses(children, showLabel, className);
  const classes = modifiers ? `btn ${modifiers}` : "btn";
  const visibleLabel = showLabel ? (
    <span className="btn-add-action__label">Add to library</span>
  ) : null;
  const opensMenu = !children && buttonProps["aria-haspopup"] === "menu";
  const isDisabled = disabled || isLoading;
  const isActive = isLoading || busy;
  const handleClick = onAdd
    ? (event: MouseEvent<HTMLButtonElement>) => {
        event.stopPropagation();
        onAdd(event);
      }
    : buttonProps.onClick;

  if (items) {
    const menuLabel = resolveAddActionLabel(isActive, loadingLabel, undefined, label);
    return (
      <div onKeyDown={keepActivationKeysLocal}>
        <LibraryItemMenu
          label={menuLabel}
          menuLabel={menuLabel}
          triggerLabel={menuLabel}
          triggerClassName={`${classes} btn-add-action--menu`}
          triggerIcon={
            <>
              <AddActionIcon isActive={isActive} Icon={Icon} />
              {visibleLabel}
              <MoreVertical className="btn-add-action__more" aria-hidden="true" />
            </>
          }
          disabled={isDisabled}
          contextMenu={false}
          align="start"
          items={items}
        />
      </div>
    );
  }

  const buttonClassName = ["btn", modifiers, opensMenu ? "btn-add-action--menu" : ""]
    .filter(Boolean)
    .join(" ");

  return (
    <TooltipButton
      {...buttonProps}
      ref={ref}
      label={resolveAddActionLabel(isActive, loadingLabel, buttonProps.title, label)}
      type={type}
      className={buttonClassName}
      disabled={isDisabled}
      onClick={handleClick}
      onKeyDown={(event) => {
        keepActivationKeysLocal(event);
        buttonProps.onKeyDown?.(event);
      }}
    >
      {children ?? <AddActionIcon isActive={isActive} Icon={Icon} />}
      {children ? null : visibleLabel}
      {opensMenu ? <MoreVertical className="btn-add-action__more" aria-hidden="true" /> : null}
    </TooltipButton>
  );
});

export default AddActionButton;
