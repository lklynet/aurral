import { useState } from "react";
import type { ConnectDeviceKind, ConnectDeviceSummary } from "../../../lib/playerConnect.ts";
import {
  useAudioConnect,
  useAudioOutput,
  useAudioQueue,
  type AudioConnectValue,
  type AudioOutputValue,
} from "../contexts/audioQueueContext";
import { classifyOutputDevice } from "../utils/audioOutput.ts";
import { formatRelativeTime } from "../utils/dateTime.ts";
import { formatPlaybackTime } from "../utils/playbackTime.ts";
import { LibraryItemMenu, type LibraryMenuItem } from "./LibraryItemMenu";
import TooltipButton from "./TooltipButton";
import { Airplay, Devices, Globe, Headphones, Laptop, Play, Smartphone, Volume2, X } from "./icons";

type QueueElsewhere = NonNullable<ReturnType<typeof useAudioQueue>["queueElsewhere"]>;

function deviceIcon(kind: ConnectDeviceKind) {
  if (kind === "desktop") return Laptop;
  if (kind === "mobile") return Smartphone;
  return Globe;
}

function devicesStateClass(isRouted: boolean, hasQueueElsewhere: boolean) {
  if (isRouted) return "player-devices--active";
  if (hasQueueElsewhere) return "player-devices--pending";
  return "";
}

function devicesTriggerLabel(
  connect: AudioConnectValue,
  output: AudioOutputValue,
  hasLocalOutputs: boolean,
  queueElsewhere: QueueElsewhere | null,
) {
  if (connect.controlledDevice) return `Controlling ${connect.controlledDevice.name}`;
  if (output.airplayWireless) return "Playing via AirPlay";
  if (output.selectedLabel) return `Audio output: ${output.selectedLabel}`;
  if (connect.otherDevices.length > 0) return "Devices";
  if (queueElsewhere && !hasLocalOutputs && !output.airplayAvailable) {
    return `Pick up from ${queueElsewhere.device}`;
  }
  if (output.airplayAvailable && !hasLocalOutputs) return "AirPlay";
  return "Audio output";
}

function peerStatusDescription(peer: ConnectDeviceSummary, currentHasQueue: boolean) {
  if (peer.hasQueue) {
    const parts = [peer.isPlaying ? "Playing" : "Paused"];
    if (peer.trackTitle) parts.push(peer.trackTitle);
    if (peer.outputLabel) parts.push(peer.outputLabel);
    return parts.join(" · ");
  }
  return currentHasQueue ? "Move playback here" : "Control device";
}

function buildControlledDeviceItems(
  connect: AudioConnectValue,
  controlled: ConnectDeviceSummary,
  currentHasQueue: boolean,
): LibraryMenuItem[] {
  const statusParts = [controlled.isPlaying ? "Playing" : "Connected"];
  if (controlled.outputLabel) statusParts.push(controlled.outputLabel);
  const items: LibraryMenuItem[] = [
    {
      id: `connect-active-${controlled.clientId}`,
      label: controlled.name,
      description: statusParts.join(" · "),
      icon: deviceIcon(controlled.kind),
      radio: true,
      selected: true,
      accent: "success",
      onSelect: () => {},
    },
    {
      id: "connect-this-device",
      label: "This device",
      description: currentHasQueue ? "Move playback here" : connect.selfName,
      icon: Laptop,
      onSelect: () => {
        if (currentHasQueue) return connect.pullPlaybackHere();
        connect.disconnectRemote();
        return true;
      },
    },
  ];

  for (const peer of connect.otherDevices) {
    if (peer.clientId === controlled.clientId) continue;
    items.push({
      id: `connect-peer-${peer.clientId}`,
      label: peer.name,
      description: peerStatusDescription(peer, currentHasQueue),
      icon: deviceIcon(peer.kind),
      onSelect: () => {
        if (peer.hasQueue || !currentHasQueue) {
          connect.attachToDevice(peer.clientId);
          return;
        }
        return connect.movePlaybackToDevice(peer.clientId);
      },
    });
  }

  items.push({
    id: "connect-disconnect",
    label: "Stop controlling",
    icon: X,
    onSelect: () => connect.disconnectRemote(),
  });

  return items;
}

function buildLocalPeerItems(
  connect: AudioConnectValue,
  output: AudioOutputValue,
  currentHasQueue: boolean,
): LibraryMenuItem[] {
  const selfOutput = output.airplayWireless ? "AirPlay" : output.selectedLabel;
  const items: LibraryMenuItem[] = [
    {
      id: "connect-self",
      label: "This device",
      description: selfOutput ? `${connect.selfName} · ${selfOutput}` : connect.selfName,
      icon: Laptop,
      radio: true,
      selected: true,
      accent: "success",
      onSelect: () => {},
    },
  ];

  for (const peer of connect.otherDevices) {
    items.push({
      id: `connect-peer-${peer.clientId}`,
      label: peer.name,
      description: peerStatusDescription(peer, currentHasQueue),
      icon: deviceIcon(peer.kind),
      onSelect: () => {
        if (peer.hasQueue || !currentHasQueue) {
          connect.attachToDevice(peer.clientId);
          return;
        }
        return connect.movePlaybackToDevice(peer.clientId);
      },
    });
    if (peer.hasQueue && currentHasQueue) {
      items.push({
        id: `connect-move-${peer.clientId}`,
        label: `Move playback to ${peer.name}`,
        description: "Replace queue and move",
        icon: Play,
        onSelect: () => connect.movePlaybackToDevice(peer.clientId),
      });
    }
  }

  return items;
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
    if (
      output.selectedSinkId !== device.id &&
      output.defaultLabel &&
      device.label === output.defaultLabel
    ) {
      continue;
    }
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
  keepsButtonMounted: boolean,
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
      const next = !keepsButtonMounted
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

function buildSpeakerSectionItems(
  output: AudioOutputValue,
  hasLocalOutputs: boolean,
  hasLivePeers: boolean,
  hasPriorItems: boolean,
): LibraryMenuItem[] {
  const outputItems: LibraryMenuItem[] = hasLocalOutputs ? buildLocalOutputItems(output) : [];
  if (output.airplayAvailable) {
    outputItems.push({
      id: "output-airplay",
      label: "AirPlay",
      icon: Airplay,
      selected: output.airplayWireless,
      separatorBefore: outputItems.length > 0 && !hasLivePeers,
      closeBeforeSelect: true,
      onSelect: () => output.showAirPlayPicker(),
    });
  }
  const first = outputItems[0];
  if (first && hasPriorItems) {
    outputItems[0] = {
      ...first,
      separatorBefore: true,
      sectionTitle: hasLivePeers ? "Speakers on this device" : undefined,
    };
  }
  return outputItems;
}

function buildDevicesMenuItems(options: {
  connect: AudioConnectValue;
  output: AudioOutputValue;
  hasLocalOutputs: boolean;
  currentHasQueue: boolean;
  queueElsewhere: QueueElsewhere | null;
  now: number;
  pickUpQueueElsewhere: () => void;
}): LibraryMenuItem[] {
  const {
    connect,
    output,
    hasLocalOutputs,
    currentHasQueue,
    queueElsewhere,
    now,
    pickUpQueueElsewhere,
  } = options;
  const hasLivePeers = connect.otherDevices.length > 0 || Boolean(connect.controlledDevice);
  const keepsButtonMounted = hasLivePeers || hasLocalOutputs || output.airplayAvailable;

  let items: LibraryMenuItem[] = [];
  if (connect.controlledDevice) {
    items = buildControlledDeviceItems(connect, connect.controlledDevice, currentHasQueue);
  } else if (connect.otherDevices.length > 0) {
    items = buildLocalPeerItems(connect, output, currentHasQueue);
  }

  items.push(...buildSpeakerSectionItems(output, hasLocalOutputs, hasLivePeers, items.length > 0));

  if (queueElsewhere) {
    items.push(
      buildQueuePickupItem(
        queueElsewhere,
        now,
        keepsButtonMounted,
        items.length > 0,
        pickUpQueueElsewhere,
      ),
    );
  }

  return items;
}

function hasLocalAudioOutputs(output: AudioOutputValue) {
  return (
    output.supportsSinkId &&
    (output.supportsSelectAudioOutput || output.devices.length > 0 || output.needsPermission)
  );
}

function hasLiveConnectPeers(connect: AudioConnectValue) {
  return connect.otherDevices.length > 0 || Boolean(connect.controlledDevice);
}

function isOutputRouted(connect: AudioConnectValue, output: AudioOutputValue) {
  return (
    Boolean(connect.controlledDevice) || Boolean(output.selectedSinkId) || output.airplayWireless
  );
}

function resolveDevicesButtonState(
  connect: AudioConnectValue,
  output: AudioOutputValue,
  queueElsewhere: QueueElsewhere | null,
  className: string,
  showControllingLabel: boolean,
) {
  const hasLocalOutputs = hasLocalAudioOutputs(output);
  const hasLivePeers = hasLiveConnectPeers(connect);
  const visible =
    hasLivePeers || hasLocalOutputs || output.airplayAvailable || Boolean(queueElsewhere);
  const triggerText =
    showControllingLabel && connect.controlledDevice
      ? `Controlling ${connect.controlledDevice.name}`
      : undefined;
  const triggerClassName = [
    className,
    "player-devices",
    triggerText ? "player-devices--labeled" : "",
    devicesStateClass(isOutputRouted(connect, output), Boolean(queueElsewhere)),
  ]
    .filter(Boolean)
    .join(" ");
  return {
    visible,
    hasLocalOutputs,
    directAirplayOnly:
      output.airplayAvailable && !hasLivePeers && !hasLocalOutputs && !queueElsewhere,
    triggerText,
    triggerClassName,
    triggerLabel: devicesTriggerLabel(connect, output, hasLocalOutputs, queueElsewhere),
  };
}

export default function PlayerDevicesButton({
  className,
  showControllingLabel = false,
}: {
  className: string;
  showControllingLabel?: boolean;
}) {
  const { isActive, queueElsewhere, pickUpQueueElsewhere } = useAudioQueue();
  const output = useAudioOutput();
  const connect = useAudioConnect();
  const [now, setNow] = useState(Date.now);

  const button = resolveDevicesButtonState(
    connect,
    output,
    queueElsewhere,
    className,
    showControllingLabel,
  );
  if (!button.visible) return null;

  if (button.directAirplayOnly) {
    return (
      <TooltipButton
        label={button.triggerLabel}
        tooltipPlacement="top"
        className={button.triggerClassName}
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

  const items = buildDevicesMenuItems({
    connect,
    output,
    hasLocalOutputs: button.hasLocalOutputs,
    currentHasQueue: isActive,
    queueElsewhere,
    now,
    pickUpQueueElsewhere,
  });

  return (
    <LibraryItemMenu
      label={button.triggerLabel}
      menuLabel="Devices"
      triggerLabel={button.triggerLabel}
      triggerIcon={<Devices aria-hidden="true" />}
      triggerText={button.triggerText}
      triggerClassName={button.triggerClassName}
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
