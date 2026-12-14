import { useState } from "react";
import { ConfirmModal } from "../../../../components/ConfirmModal";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { GripVertical } from "../../../../components/icons";
import PillToggle from "../../../../components/PillToggle";
import TooltipButton from "../../../../components/TooltipButton";
import { SettingsInput } from "../../components/SettingsField";
import { Select } from "../../../../components/Select";
import { useServerSettings } from "../../SettingsProviders";
import {
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  SettingsServiceRow,
  SettingsNote,
} from "../../SettingsLayout";
import type { QualityProfile } from "../../../../../../backend/db/helpers/settings.ts";
import {
  QUALITY_PRESETS,
  QUALITY_TIERS,
  qualityPresetOf,
  type QualityPreset,
} from "../../../../../../lib/qualityTiers.ts";

type ServerSettings = ReturnType<typeof useServerSettings>;

const PRESET_OPTIONS = [
  {
    value: "lossless",
    label: "Lossless",
    help: "Prefer FLAC. Allow MP3 or AAC as a fallback.",
  },
  {
    value: "smaller",
    label: "Smaller files",
    help: "Prefer MP3 or AAC. Allow FLAC as a fallback.",
  },
] satisfies { value: QualityPreset; label: string; help: string }[];

const CUSTOM_OPTION = {
  value: "custom",
  label: "Custom",
  help: null,
};

const tierLabel = (id: string) => QUALITY_TIERS.find((tier) => tier.id === id)?.label ?? id;

function readQualityProfile(settings: ServerSettings["settings"]) {
  const profile: Partial<QualityProfile> = settings.qualityProfile || {};
  const order = Array.isArray(profile.order) ? profile.order : QUALITY_TIERS.map((tier) => tier.id);
  const enabled = new Set(Array.isArray(profile.enabled) ? profile.enabled : order);
  const preset = qualityPresetOf({ order, enabled: [...enabled], cutoff: profile.cutoff ?? "" });
  const choice = PRESET_OPTIONS.find((option) => option.value === preset) ?? CUSTOM_OPTION;
  return { profile, order, enabled, choice };
}

function useQualityProfile() {
  const { settings, updateSettings } = useServerSettings();
  const quality = readQualityProfile(settings);
  const update = (patch: Partial<QualityProfile>) =>
    updateSettings({ ...settings, qualityProfile: { ...quality.profile, ...patch } });
  return { ...quality, update };
}

function customQualityHelp(enabled: Set<string>) {
  const allowed = QUALITY_TIERS.filter((tier) => enabled.has(tier.id));
  if (allowed.length === 1) return `${allowed[0]?.label} only. No fallback.`;
  if (allowed.length && allowed.every((tier) => tier.family === "flac"))
    return "FLAC only. No fallback.";
  return `${allowed.length} of ${QUALITY_TIERS.length} qualities allowed.`;
}

function AutomaticUpgrades({ summary = false }: { summary?: boolean }) {
  const { profile, update } = useQualityProfile();
  const days = profile.intervalDays ?? 2;
  const interval = days === 1 ? "Every day" : `Every ${days} days`;
  const help =
    profile.automaticUpgrades && profile.cutoff
      ? `${interval}, up to ${tierLabel(profile.cutoff)}.`
      : "Look for better copies of downloaded tracks.";
  return (
    <SettingsRow
      label="Automatic upgrades"
      htmlFor="quality-automatic-upgrades"
      help={summary ? help : undefined}
    >
      <PillToggle
        id="quality-automatic-upgrades"
        checked={profile.automaticUpgrades === true}
        aria-label="Automatic upgrades"
        onChange={(event) => update({ automaticUpgrades: event.target.checked })}
      />
    </SettingsRow>
  );
}

export function QualityGroup({ onlyYtdlp }: { onlyYtdlp: boolean }) {
  const { choice, enabled, update } = useQualityProfile();
  const [pending, setPending] = useState<(typeof PRESET_OPTIONS)[number] | null>(null);
  const custom = choice.value === "custom";

  const apply = (preset: QualityPreset) => {
    const tiers = QUALITY_PRESETS[preset];
    update({ order: [...tiers.order], enabled: [...tiers.enabled], cutoff: tiers.cutoff });
    setPending(null);
  };

  const choose = (value: string) => {
    const preset = PRESET_OPTIONS.find((option) => option.value === value);
    if (!preset || preset.value === choice.value) return;
    if (custom) setPending(preset);
    else apply(preset.value);
  };

  return (
    <>
      <SettingsGroup title="Quality">
        <SettingsRow
          label="Preferred quality"
          htmlFor="quality-preset"
          help={choice.help ?? customQualityHelp(enabled)}
        >
          <Select
            id="quality-preset"
            value={choice.value}
            onChange={choose}
            options={custom ? [...PRESET_OPTIONS, CUSTOM_OPTION] : PRESET_OPTIONS}
          />
        </SettingsRow>
        <AutomaticUpgrades summary />
        <SettingsServiceRow
          to="downloads/quality"
          name="Advanced quality"
          detail="Formats, cutoff and upgrade interval"
        />
        {onlyYtdlp ? (
          <SettingsNote>
            yt-dlp downloads tracks in AAC. Add another source for FLAC, full albums or upgrades.
          </SettingsNote>
        ) : null}
      </SettingsGroup>
      {pending ? (
        <ConfirmModal
          open
          title="Replace custom quality?"
          body={`${pending.help} This replaces your format order, exclusions and cutoff. Your upgrade schedule stays the same.`}
          confirmLabel={`Use ${pending.label}`}
          cancelLabel="Keep custom"
          busyLabel="Applying…"
          tone="primary"
          onCancel={() => setPending(null)}
          onConfirm={() => apply(pending.value)}
        />
      ) : null}
    </>
  );
}

function QualityTier({
  id,
  allowed,
  cutoff,
  onAllowed,
}: {
  id: string;
  allowed: boolean;
  cutoff: boolean;
  onAllowed: (allowed: boolean) => void;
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
  const label = tierLabel(id);

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={`downloads-quality__tier${allowed ? "" : " is-off"}${isDragging ? " is-dragging" : ""}`}
    >
      <TooltipButton
        ref={setActivatorNodeRef}
        label="Drag to reorder"
        aria-label={`Reorder ${label}`}
        className="btn btn-ghost btn-icon btn-sm downloads-quality__grip"
        {...attributes}
        {...listeners}
      >
        <GripVertical aria-hidden="true" />
      </TooltipButton>
      <span className="downloads-quality__name">{label}</span>
      {cutoff ? <span className="downloads-muted">Cutoff</span> : null}
      <PillToggle
        checked={allowed}
        disabled={cutoff}
        aria-label={`Allow ${label}`}
        onChange={(event) => onAllowed(event.target.checked)}
      />
    </div>
  );
}

export function QualityProfileDetail() {
  const { profile, order, enabled, update } = useQualityProfile();
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const setAllowed = (id: string, allowed: boolean) => {
    const nextEnabled = allowed ? [...enabled, id] : [...enabled].filter((tierId) => tierId !== id);
    if (!nextEnabled.length) return;
    update({
      enabled: nextEnabled,
      cutoff:
        profile.cutoff !== undefined && nextEnabled.includes(profile.cutoff)
          ? profile.cutoff
          : order.find((tierId) => nextEnabled.includes(tierId)),
    });
  };

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    update({
      order: arrayMove(order, order.indexOf(String(active.id)), order.indexOf(String(over.id))),
    });
  };

  return (
    <SettingsPage title="Advanced quality" back="Downloads">
      <SettingsGroup
        title="Quality tiers"
        note="Drag to rank your preferred formats first. Turn off any you want to exclude."
      >
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={[restrictToVerticalAxis, restrictToParentElement]}
          onDragEnd={handleDragEnd}
        >
          <SortableContext items={order} strategy={verticalListSortingStrategy}>
            <div className="downloads-quality">
              {order.map((id) => (
                <QualityTier
                  key={id}
                  id={id}
                  allowed={enabled.has(id)}
                  cutoff={profile.cutoff === id}
                  onAllowed={(allowed) => setAllowed(id, allowed)}
                />
              ))}
            </div>
          </SortableContext>
        </DndContext>
      </SettingsGroup>
      <SettingsGroup title="Upgrades">
        <SettingsRow label="Cutoff" htmlFor="quality-cutoff" help="Stop upgrading at this quality.">
          <Select
            id="quality-cutoff"
            value={profile.cutoff ?? ""}
            onChange={(cutoff) => update({ cutoff })}
            options={[
              ...(profile.cutoff === undefined ? [{ value: "", label: "Not set" }] : []),
              ...order
                .filter((id) => enabled.has(id))
                .map((id) => ({ value: id, label: tierLabel(id) })),
            ]}
          />
        </SettingsRow>
        <AutomaticUpgrades />
        {profile.automaticUpgrades === true ? (
          <SettingsRow
            label="Upgrade interval"
            htmlFor="quality-upgrade-interval"
            help="Days between checks for each track."
          >
            <SettingsInput
              id="quality-upgrade-interval"
              type="number"
              min="1"
              max="365"
              value={profile.intervalDays ?? 2}
              onChange={(event) =>
                update({ intervalDays: Number.parseInt(event.target.value, 10) || 2 })
              }
            />
          </SettingsRow>
        ) : null}
      </SettingsGroup>
    </SettingsPage>
  );
}
