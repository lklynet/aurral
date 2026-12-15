import { isOwnKey } from "../../../../../lib/ownKey.ts";
import * as v from "valibot";
import { condition, creditLabel, hints, summary } from "./ruleDetails.ts";
import { LibraryValues, NumericValues } from "./RuleValues.tsx";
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
  Trash2,
  X,
} from "../../../components/icons";
import { Select } from "../../../components/Select";
import TooltipButton from "../../../components/TooltipButton";
import StatePanel from "../../../components/StatePanel";
import {
  smartFields,
  smartGroups,
  creditRoles,
  isTextField,
  smartRuleSchema,
  ruleMinimum,
  ruleMaximum,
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
  const common: SmartField[] = ["genre", "artist", "year", "lastPlayed", "favorite", "added"];
  const browsing = !search && !group;
  const results = browsing
    ? common.filter((field) => !options.hidden.includes(field))
    : categories.flatMap(({ fields, name }) => {
        if (!search) return group === name ? fields : [];
        return fields.filter((field) =>
          [name, field, smartFields[field][0], smartFields[field][2], hints[field]]
            .join(" ")
            .toLowerCase()
            .includes(search),
        );
      });
  const startsWithQuery = (field: SmartField) =>
    smartFields[field][0].toLowerCase().startsWith(search);
  if (search) results.sort((a, b) => Number(startsWithQuery(b)) - Number(startsWithQuery(a)));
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
      <div className="smart-picker">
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
          <button
            type="button"
            key={field}
            className="smart-option"
            aria-label={smartFields[field][0]}
            aria-description={hints[field]}
            onClick={() => add(field)}
          >
            <div>
              {smartFields[field][0]}
              {!browsing && hints[field] && <small>{hints[field]}</small>}
            </div>
            <ChevronRight />
          </button>
        ))}
        {!browsing && !results.length && (
          <StatePanel title="No matching rules" message="Try another search." />
        )}
        {browsing && <h4>All rules</h4>}
        {browsing &&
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

function invalidMessage(rule: SmartRule) {
  const { field, op, value, to } = rule;
  if (isTextField(field)) return "Choose a value or remove this rule.";
  if (op === "between" && (!value || !to)) return "Choose a range or enter both values.";
  const min = ruleMinimum[field] ?? 0;
  const max = ruleMaximum[field];
  if (Number(to) < Number(value)) return "The end of the range must be at least the start.";
  return max ? `Enter a value from ${min} to ${max}.` : `Enter a number of ${min} or more.`;
}

export function RuleRow({
  rule,
  open,
  onToggle,
  onChange,
  onRemove,
  options,
}: {
  rule: SmartRule;
  open: boolean;
  onToggle: () => void;
  onChange: (value: SmartRule) => void;
  onRemove: () => void;
  options: Choices;
}) {
  const { field, op } = rule;
  const [name, ops] = smartFields[field];
  const update = (patch: Partial<SmartRule>) => onChange({ ...rule, ...patch });
  const valid = v.is(smartRuleSchema, rule);
  if (!open)
    return (
      <button type="button" className="smart-summary" aria-expanded={false} onClick={onToggle}>
        <span>{name}</span>
        <strong>{valid ? summary(rule, options.playlists) : "Finish rule"}</strong>
        <ChevronRight aria-hidden="true" />
      </button>
    );
  return (
    <div className="smart-rule">
      <div className="smart-heading">
        <strong>{name}</strong>
        <Select
          className="smart-condition"
          aria-label={name + " condition"}
          value={op}
          options={ops.map((item) => ({ value: item, label: condition(field, item) }))}
          onChange={(next) => update({ op: next, to: undefined })}
        />
        <button
          type="button"
          className="btn btn-ghost smart-add"
          disabled={!valid}
          onClick={onToggle}
        >
          Done
        </button>
        <TooltipButton
          className="btn btn-ghost btn-icon btn-sm"
          label={`Remove ${name} rule`}
          onClick={onRemove}
        >
          <Trash2 />
        </TooltipButton>
      </div>
      {hints[field] && <small>{hints[field]}</small>}
      {field === "credits" && (
        <Select
          aria-label="Credit role"
          options={creditRoles.map((role) => ({ value: role, label: creditLabel(role) }))}
          value={rule.role ?? "producers"}
          onChange={(role) => update({ role, value: "" })}
        />
      )}
      <RuleValue rule={rule} options={options} update={update} />
      {(field === "plays" || field === "artistPlays") && (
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
      {!valid && <small role="status">{invalidMessage(rule)}</small>}
    </div>
  );
}

function RuleValue({
  rule,
  options,
  update,
}: {
  rule: SmartRule;
  options: Choices;
  update: (patch: Partial<SmartRule>) => void;
}) {
  const { field, op, value } = rule;
  const [name, , detail] = smartFields[field];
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
  if (isTextField(field))
    return <LibraryValues key={rule.role} field={field} rule={rule} update={update} />;
  return <NumericValues rule={rule} update={update} />;
}
