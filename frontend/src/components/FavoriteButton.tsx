import { Heart } from "./icons";
import TooltipButton from "./TooltipButton";

export function FavoriteButton({
  active,
  pending,
  label,
  onClick,
  className = "",
}: {
  active: boolean;
  pending: boolean;
  label: string;
  onClick: () => void;
  className?: string;
}) {
  return (
    <TooltipButton
      className={"native-library-favorite " + className + (active ? " is-active" : "")}
      onClick={onClick}
      disabled={pending}
      label={active ? "Remove from favorites" : "Add to favorites"}
      aria-label={active ? "Remove " + label + " from favorites" : "Add " + label + " to favorites"}
      aria-pressed={active}
    >
      <Heart aria-hidden="true" fill={active ? "currentColor" : "none"} />
    </TooltipButton>
  );
}
