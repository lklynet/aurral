import { isOwnKey } from "../../../../../lib/ownKey.ts";
import { useState } from "react";
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  Clock,
  Library,
  List,
  ListMusic,
  Music,
  Search,
  Share,
  Tag,
  X,
} from "../../../components/icons";
import { Select } from "../../../components/Select";
import TooltipButton from "../../../components/TooltipButton";
import StatePanel from "../../../components/StatePanel";
import {
  smartFields,
  smartGroups,
  creditRoles,
  numericField,
  type SmartRule,
  type SmartField,
} from "../../../../../lib/smartPlaylist.ts";

const icons = {
  Music,
  Listening: Clock,
  Releases: ListMusic,
  "Your Library": Library,
  "Sound & audio": Activity,
  AurralBrainz: Share,
  "File tags": Tag,
  "Track & edition": List,
};
const groups = Object.keys(smartGroups).filter((key) => isOwnKey(smartGroups, key));
type Choices = { hidden: SmartField[]; playlists: { id: string; name: string }[] };

function initialValue(field: SmartField, options: Choices) {
  const detail = smartFields[field][2];
  if (field === "playlist") return options.playlists[0]?.id ?? "";
  if (detail && typeof detail !== "string") return detail[0] ?? "";
  if (detail === "days") return "30";
  return field === "top" ? "10" : "";
}

export function RulePicker({
  options,
  onPick,
  onClose,
}: {
  options: Choices;
  onPick: (rule: SmartRule) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState<keyof typeof smartGroups>();
  const search = query.toLowerCase().trim();
  const categories = groups
    .map((name) => ({
      name,
      fields: smartGroups[name].filter((field) => !options.hidden.includes(field)),
    }))
    .filter((entry) => entry.fields.length);
  const results = categories.flatMap(({ fields, name }) => {
    if (!search) return group === name ? fields : [];
    return fields.filter((field) =>
      [name, field, smartFields[field][0], smartFields[field][2]]
        .join(" ")
        .toLowerCase()
        .includes(search),
    );
  });
  function add(field: SmartField) {
    const op = field === "year" ? "between" : (smartFields[field][1][0] ?? "is");
    onPick({ field, op, value: initialValue(field, options) });
  }
  return (
    <div>
      <div className="smart-heading">
        {group && !search ? (
          <button type="button" className="btn btn-ghost" onClick={() => setGroup(undefined)}>
            <ChevronLeft />
            {group}
          </button>
        ) : (
          <h3>Add rule</h3>
        )}
        <TooltipButton
          label="Close rule picker"
          className="btn btn-ghost btn-icon"
          onClick={onClose}
        >
          <X />
        </TooltipButton>
      </div>
      <div className="smart-group">
        <label className="smart-search">
          <Search />
          <input
            type="search"
            value={query}
            placeholder="Find a rule"
            aria-label="Find a rule"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        {results.map((field) => (
          <button type="button" key={field} className="smart-option" onClick={() => add(field)}>
            {smartFields[field][0]}
            <ChevronRight />
          </button>
        ))}
        {(search || group) && !results.length && (
          <StatePanel title="No matching rules" message="Try another search." />
        )}
        {!search &&
          !group &&
          categories.map(({ name, fields }) => {
            const Icon = icons[name];
            return (
              <button
                type="button"
                key={name}
                className="smart-option"
                onClick={() => setGroup(name)}
              >
                <Icon />
                {name}
                <span>{fields.length}</span>
                <ChevronRight />
              </button>
            );
          })}
      </div>
    </div>
  );
}

export function Choice<T extends string>({
  label,
  value,
  values,
  onChange,
}: {
  label: string;
  value: T;
  values: readonly T[];
  onChange: (v: T) => void;
}) {
  return (
    <Select
      aria-label={label}
      value={value}
      options={values.map((value) => ({ label: value, value }))}
      onChange={onChange}
    />
  );
}

export function RuleRow({
  rule,
  onChange,
  onRemove,
  options,
}: {
  rule: SmartRule;
  onChange: (value: SmartRule) => void;
  onRemove: () => void;
  options: Choices;
}) {
  const { field, op } = rule;
  const [name, ops] = smartFields[field];
  const update = (patch: Partial<SmartRule>) => onChange({ ...rule, ...patch });
  const isCount = field === "plays" || field === "artistPlays";
  return (
    <div className="smart-rule">
      <div className="smart-heading">
        <strong>{name}</strong>
        <TooltipButton
          className="btn btn-ghost btn-icon btn-sm"
          label={`Remove ${name} rule`}
          onClick={onRemove}
        >
          <X />
        </TooltipButton>
      </div>
      <div className="smart-values">
        {field === "credits" && (
          <Choice
            label="Credit role"
            values={creditRoles}
            value={rule.role ?? "producers"}
            onChange={(role) => update({ role })}
          />
        )}
        <Choice
          label={name + " condition"}
          value={op}
          values={ops}
          onChange={(next) => update({ op: next, to: undefined })}
        />
        <RuleValue rule={rule} options={options} update={update} />
        {isCount && (
          <Select
            aria-label={name + " period"}
            value={rule.days ?? 0}
            options={[0, 7, 30, 90, 365].map((days) => ({
              value: days,
              label: days ? `Last ${days} days` : "All time",
            }))}
            onChange={(days) => update({ days: days || undefined })}
          />
        )}
      </div>
    </div>
  );
}

function hint(field: SmartField, name: string) {
  if (["genre", "format", "version", "releaseType"].includes(field)) return "Separate with commas";
  if (field === "year") return "Year";
  if (field === "country") return "GB";
  if (field === "playHour") return "0–23";
  return name;
}
function RuleValue({
  rule,
  options,
  update,
}: {
  rule: SmartRule;
  options: Choices;
  update: (values: Partial<SmartRule>) => void;
}) {
  const { field, op, value } = rule;
  const [name, , detail] = smartFields[field];
  const numeric = numericField(field);
  if (op === "never") return null;
  if (field === "playlist")
    return (
      <Select
        aria-label="Playlist"
        value={value}
        options={options.playlists.map((p) => ({ label: p.name, value: p.id }))}
        onChange={(id) => update({ value: id })}
        searchable
      />
    );
  if (detail && typeof detail !== "string")
    return (
      <Choice
        label={name}
        value={value}
        values={detail}
        onChange={(next) => update({ value: next })}
      />
    );
  const unit = detail === "year" ? "" : detail;
  return (
    <>
      <input
        className="input"
        type={numeric ? "number" : "text"}
        maxLength={180}
        aria-label={name}
        value={value}
        placeholder={hint(field, name)}
        onChange={(event) => update({ value: event.target.value })}
      />
      {op === "between" && (
        <>
          to
          <input
            type="number"
            className="input"
            aria-label={name + " upper bound"}
            value={rule.to ?? ""}
            placeholder="To"
            onChange={(event) => update({ to: event.target.value })}
          />
        </>
      )}
      {unit && (
        <span>
          {unit}
          {op === "over" && unit === "days" ? " ago" : ""}
        </span>
      )}
    </>
  );
}
