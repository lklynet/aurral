import { Heart } from "./icons";
import TooltipButton from "./TooltipButton";

export type FavoriteControl = {
  active: boolean;
  pending: boolean;
  onToggle: (source?: "menu") => void;
};

export function favoriteActionLabel(active?: boolean) {
  return active ? "Remove from favorites" : "Add to favorites";
}

export function FavoriteButton({
  active,
  pending,
  label,
  onToggle,
}: FavoriteControl & { label: string }) {
  return (
    <TooltipButton
      className={`native-library-favorite${active ? " is-active" : ""}`}
      onClick={() => onToggle()}
      disabled={pending}
      label={favoriteActionLabel(active)}
      aria-label={active ? "Remove " + label + " from favorites" : "Add " + label + " to favorites"}
      aria-pressed={active}
    >
      <Heart aria-hidden="true" fill={active ? "currentColor" : "none"} />
    </TooltipButton>
  );
}
