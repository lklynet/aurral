import {
  multipleValues,
  ruleValues,
  smartFields,
  smartValueLabel,
  type SmartField,
  type SmartRule,
} from "../../../../../lib/smartPlaylist.ts";

function condition(field: SmartField, op: SmartRule["op"]) {
  if (multipleValues(field) && op === "is") return "Is any of";
  if (multipleValues(field) && op === "is not") return "Is none of";
  if (op === "over" && smartFields[field][2] === "days") return "More than";
  return op.charAt(0).toUpperCase() + op.slice(1);
}

function unitFor({ field, op, value, to }: SmartRule) {
  const detail = smartFields[field][2];
  if (typeof detail !== "string" || detail === "year") return "";
  if (detail === "days")
    return (Number(to ?? value) === 1 ? "day" : "days") + (op === "over" ? " ago" : "");
  return detail;
}

function creditLabel(role: NonNullable<SmartRule["role"]>) {
  return role === "djMixers" ? "DJ mixers" : role.charAt(0).toUpperCase() + role.slice(1);
}

export function ruleSummary(rule: SmartRule, playlists: { id: string; name: string }[]) {
  const { field, op, value, to, role, days } = rule;
  const fieldName = smartFields[field][0];
  if (op === "never") return `${fieldName}: Never`;
  const label =
    field === "playlist"
      ? (playlists.find((p) => p.id === value)?.name ?? "Unavailable playlist")
      : ruleValues(field, value)
          .map((item) => smartValueLabel(field, item))
          .join(", ");
  const range = op === "between" ? `${value} to ${to}` : label;
  const prefix = op === "is" || op === "between" ? "" : condition(field, op);
  const detail = [
    field === "credits" ? creditLabel(role ?? "producers") : "",
    prefix,
    range,
    unitFor(rule),
    days ? `· Last ${days} days` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `${fieldName}: ${detail}`;
}
