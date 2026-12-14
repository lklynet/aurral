export function LibraryChoice({
  name,
  label,
  detail,
  checked,
  disabled,
  onSelect,
}: {
  name: string;
  label: string;
  detail: string;
  checked: boolean;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <label className="settings-service library-choice">
      <input type="radio" name={name} checked={checked} disabled={disabled} onChange={onSelect} />
      <span className="settings-service__name">
        {label}
        <span className="settings-service__detail">{detail}</span>
      </span>
    </label>
  );
}
