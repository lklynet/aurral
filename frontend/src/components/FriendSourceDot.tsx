import Tooltip from "./Tooltip";

const clampSlot = (slot: number) => ((((Math.floor(slot) - 1) % 6) + 6) % 6) + 1;

export function FriendDot({ colorSlot, dimmed = false }: { colorSlot: number; dimmed?: boolean }) {
  return (
    <span
      className="friend-dot"
      data-slot={clampSlot(colorSlot)}
      data-dimmed={dimmed || undefined}
      aria-hidden="true"
    />
  );
}

export function FriendSourceDot({ handle, colorSlot }: { handle: string; colorSlot: number }) {
  return (
    <Tooltip content={`From @${handle}`}>
      <span className="friend-dot-trigger" role="img" aria-label={`From @${handle}`} tabIndex={0}>
        <FriendDot colorSlot={colorSlot} />
      </span>
    </Tooltip>
  );
}
