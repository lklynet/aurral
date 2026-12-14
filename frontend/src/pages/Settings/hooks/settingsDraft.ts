import { checkForChanges, type SettingsState } from "../utils";

export function createSettingsDraft(
  initial: SettingsState,
  write: (value: SettingsState) => Promise<SettingsState>,
  display: (value: SettingsState) => void,
) {
  let confirmed = initial;
  let current = initial;
  let submitted = initial;
  let pending: Promise<void> | null = null;

  function edit(value: SettingsState) {
    current = value;
    display(value);
  }

  function flush(override?: SettingsState): Promise<void> {
    if (override) current = override;
    if (!checkForChanges(current, submitted)) return pending ?? Promise.resolve();
    const value = current;
    submitted = value;
    const request = write(value)
      .then((saved) => {
        confirmed = saved;
      })
      .finally(() => {
        if (pending === request) {
          pending = null;
          submitted = confirmed;
          if (!checkForChanges(current, value)) edit(confirmed);
        }
      });
    pending = request;
    return request;
  }

  return {
    edit,
    flush,
    get unsent() {
      return checkForChanges(current, submitted);
    },
    get dirty() {
      return !!pending || checkForChanges(current, confirmed);
    },
  };
}
