import { useState } from "react";
import {
  useAudioOutput,
  useAudioQueue,
  type AudioOutputValue,
} from "../contexts/audioQueueContext";
import { classifyOutputDevice } from "../utils/audioOutput.ts";
import { formatRelativeTime } from "../utils/dateTime.ts";
import { formatPlaybackTime } from "../utils/playbackTime.ts";
import { LibraryItemMenu, type LibraryMenuItem } from "./LibraryItemMenu";
import TooltipButton from "./TooltipButton";
import { Airplay, Devices, Headphones, Play, Volume2 } from "./icons";

type QueueElsewhere = NonNullable<ReturnType<typeof useAudioQueue>["queueElsewhere"]>;

function devicesStateClass(isRouted: boolean, hasQueueElsewhere: boolean) {
  if (isRouted) return "player-devices--active";
  if (hasQueueElsewhere) return "player-devices--pending";
  return "";
}

function devicesTriggerLabel(
  output: AudioOutputValue,
  hasLocalOutputs: boolean,
  queueElsewhere: QueueElsewhere | null,
) {
  if (output.airplayWireless) return "Playing via AirPlay";
  if (output.selectedLabel) return `Audio output: ${output.selectedLabel}`;
  if (queueElsewhere && !hasLocalOutputs && !output.airplayAvailable) {
    return `Pick up from ${queueElsewhere.device}`;
  }
  if (output.airplayAvailable && !hasLocalOutputs) return "AirPlay";
  return "Audio output";
}

function buildNativePickerItems(output: AudioOutputValue): LibraryMenuItem[] {
  const items: LibraryMenuItem[] = [];
  if (output.selectedSinkId) {
    items.push({
      id: "output-default",
      label: "System default",
      description: output.defaultLabel ?? undefined,
      icon: Volume2,
      radio: true,
      selected: false,
      onSelect: () => output.selectOutput(""),
    });
    const selectedName = output.selectedLabel ?? "External speaker";
    items.push({
      id: "output-selected",
      label: selectedName,
      icon: classifyOutputDevice(selectedName) === "headphones" ? Headphones : Volume2,
      radio: true,
      selected: true,
      closeBeforeSelect: true,
      onSelect: () => output.chooseOutputNative(),
    });
  }
  items.push({
    id: "output-choose",
    label: "Choose speaker…",
    description: output.selectedSinkId ? undefined : (output.defaultLabel ?? "System default"),
    icon: Volume2,
    closeBeforeSelect: true,
    onSelect: () => output.chooseOutputNative(),
  });
  return items;
}

function buildPermissionItems(output: AudioOutputValue): LibraryMenuItem[] {
  const items: LibraryMenuItem[] = [];
  if (output.selectedSinkId) {
    items.push({
      id: "output-default",
      label: "System default",
      icon: Volume2,
      radio: true,
      selected: false,
      onSelect: () => output.selectOutput(""),
    });
  }
  items.push({
    id: "output-permission",
    label: "Show speakers…",
    description: "Allow access to list devices",
    icon: Volume2,
    keepOpen: true,
    onSelect: () => output.requestDeviceListAccess(),
  });
  return items;
}

function buildLocalOutputItems(output: AudioOutputValue): LibraryMenuItem[] {
  if (output.supportsSelectAudioOutput) return buildNativePickerItems(output);
  if (output.needsPermission) return buildPermissionItems(output);

  const items: LibraryMenuItem[] = [
    {
      id: "output-default",
      label: "System default",
      description: output.defaultLabel ?? undefined,
      icon: Volume2,
      radio: true,
      selected: output.selectedSinkId === "",
      onSelect: () => output.selectOutput(""),
    },
  ];
  for (const device of output.devices) {
    items.push({
      id: `output-${device.id}`,
      label: device.label,
      icon: device.kind === "headphones" ? Headphones : Volume2,
      radio: true,
      selected: output.selectedSinkId === device.id,
      onSelect: () => output.selectOutput(device.id, device.label),
    });
  }
  return items;
}

function buildQueuePickupItem(
  queueElsewhere: QueueElsewhere,
  now: number,
  hasOutputControls: boolean,
  hasPriorItems: boolean,
  pickUpQueueElsewhere: () => void,
): LibraryMenuItem {
  return {
    id: "pick-up",
    label: `Pick up from ${queueElsewhere.device}`,
    description: [
      queueElsewhere.title,
      formatPlaybackTime(queueElsewhere.position),
      formatRelativeTime(new Date(Math.min(queueElsewhere.savedAt, now)), {
        now: new Date(now),
      }),
    ].join(" · "),
    icon: Play,
    separatorBefore: hasPriorItems,
    closeBeforeSelect: true,
    onSelect: () => {
      const next = !hasOutputControls
        ? document.activeElement?.closest(".native-library-item-menu")?.nextElementSibling
        : null;
      const target = next?.matches("button") ? next : next?.querySelector("button");
      pickUpQueueElsewhere();
      if (target instanceof HTMLElement) {
        requestAnimationFrame(() => target.focus({ preventScroll: true }));
      }
    },
  };
}

function buildDevicesMenuItems(
  output: AudioOutputValue,
  hasLocalOutputs: boolean,
  queueElsewhere: QueueElsewhere | null,
  now: number,
  pickUpQueueElsewhere: () => void,
): LibraryMenuItem[] {
  const hasOutputControls = hasLocalOutputs || output.airplayAvailable;
  const items: LibraryMenuItem[] = hasLocalOutputs ? buildLocalOutputItems(output) : [];

  if (output.airplayAvailable) {
    items.push({
      id: "output-airplay",
      label: "AirPlay",
      icon: Airplay,
      selected: output.airplayWireless,
      separatorBefore: items.length > 0,
      closeBeforeSelect: true,
      onSelect: () => output.showAirPlayPicker(),
    });
  }

  if (queueElsewhere) {
    items.push(
      buildQueuePickupItem(
        queueElsewhere,
        now,
        hasOutputControls,
        items.length > 0,
        pickUpQueueElsewhere,
      ),
    );
  }

  return items;
}

export default function PlayerDevicesButton({ className }: { className: string }) {
  const { queueElsewhere, pickUpQueueElsewhere } = useAudioQueue();
  const output = useAudioOutput();
  const [now, setNow] = useState(Date.now);

  const hasLocalOutputs =
    output.supportsSinkId &&
    (output.supportsSelectAudioOutput || output.devices.length > 0 || output.needsPermission);

  if (!hasLocalOutputs && !output.airplayAvailable && !queueElsewhere) return null;

  const isRouted = Boolean(output.selectedSinkId) || output.airplayWireless;
  const triggerClassName = [
    className,
    "player-devices",
    devicesStateClass(isRouted, Boolean(queueElsewhere)),
  ]
    .filter(Boolean)
    .join(" ");
  const triggerLabel = devicesTriggerLabel(output, hasLocalOutputs, queueElsewhere);

  if (output.airplayAvailable && !hasLocalOutputs && !queueElsewhere) {
    return (
      <TooltipButton
        label={triggerLabel}
        tooltipPlacement="top"
        className={triggerClassName}
        aria-pressed={output.airplayWireless}
        onClick={(event) => {
          event.stopPropagation();
          output.showAirPlayPicker();
        }}
      >
        <Airplay aria-hidden="true" />
      </TooltipButton>
    );
  }

  const items = buildDevicesMenuItems(
    output,
    hasLocalOutputs,
    queueElsewhere,
    now,
    pickUpQueueElsewhere,
  );

  return (
    <LibraryItemMenu
      label={triggerLabel}
      menuLabel="Devices"
      triggerLabel={triggerLabel}
      triggerIcon={<Devices aria-hidden="true" />}
      triggerClassName={triggerClassName}
      contextMenu={false}
      tooltipPlacement="top"
      onMenuOpen={() => {
        setNow(Date.now());
        if (output.supportsSinkId) void output.refreshDevices();
      }}
      items={items}
    />
  );
}
