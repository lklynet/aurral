import { useState } from "react";
import { LibraryItemMenu } from "../../../../components/LibraryItemMenu";
import { MoreHorizontal } from "../../../../components/icons";
import {
  supporterCheckoutUrl,
  useSupporter,
  useUpdateSupporter,
} from "../../../../hooks/useSupporter";
import { getApiErrorMessage } from "../../../../utils/api/errors";
import { SettingsNote, SettingsRow } from "../../SettingsLayout";

export function SupporterRow() {
  const { data, isError } = useSupporter();
  const [editing, setEditing] = useState(false);
  const save = useUpdateSupporter();

  function cancel() {
    save.reset();
    setEditing(false);
  }

  if (!data)
    return isError ? (
      <SettingsNote tone="error">Couldn’t load supporter status.</SettingsNote>
    ) : null;
  const failure = save.error && (
    <SettingsNote tone="error">
      {getApiErrorMessage(save.error, "Couldn’t update supporter status.")}
    </SettingsNote>
  );

  if (data.supporter) {
    return (
      <>
        <div className="supporter-note">
          <div className="supporter-note__record" aria-hidden="true">
            <img src={`${import.meta.env.BASE_URL}arralogo.svg`} alt="" />
          </div>
          <div>
            <strong>Aurral Supporter</strong>
            <p>Thanks for helping me keep Aurral free for everyone.</p>
            <svg viewBox="0 0 67 29" width="59" height="27" aria-label="Lee" role="img">
              <path
                d="M2 18C10 17 26 7 24 3 21-2 12 12 10 17S6 25 4 24C1 20 13 20 19 21S37 25 47 24M21 17C26 18 33 11 29 11 25 11 19 20 26 20 32 20 44 10 40 10 36 10 30 19 37 19 43 19 51 13 59 13"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
                fill="none"
              />
            </svg>
          </div>
          <LibraryItemMenu
            label="Supporter"
            triggerIcon={<MoreHorizontal />}
            triggerClassName="btn btn-ghost btn-icon"
            disabled={save.isPending}
            items={[
              {
                id: "remove",
                label: "Remove key from server",
                danger: true,
                onSelect: () => save.mutate({ key: null }),
              },
            ]}
          />
        </div>
        {failure}
      </>
    );
  }

  if (!editing)
    return (
      <SettingsRow label="Support Aurral">
        {supporterCheckoutUrl && (
          <a
            className="btn btn-ghost btn-sm supporter-enter"
            href={supporterCheckoutUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            Get a key · $25
          </a>
        )}
        <button
          type="button"
          className="btn btn-ghost btn-sm supporter-enter"
          onClick={() => setEditing(true)}
        >
          Enter supporter key
        </button>
      </SettingsRow>
    );

  return (
    <form
      onKeyDown={(event) => {
        if (event.key === "Escape" && !save.isPending) {
          event.stopPropagation();
          cancel();
        }
      }}
      onSubmit={(event) => {
        event.preventDefault();
        const key = new FormData(event.currentTarget).get("key");
        if (typeof key === "string") save.mutate({ key }, { onSuccess: () => setEditing(false) });
      }}
    >
      <SettingsRow
        label="Supporter key"
        htmlFor="supporter-key"
        help="One key covers everyone on this server."
        stack
      >
        <input
          id="supporter-key"
          className="input"
          name="key"
          placeholder="Paste your key"
          required
          autoFocus
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          disabled={save.isPending}
        />
        <div className="supporter-actions">
          <button
            type="button"
            className="btn btn-ghost"
            disabled={save.isPending}
            onClick={cancel}
          >
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={save.isPending}>
            Apply key
          </button>
        </div>
        {failure}
      </SettingsRow>
    </form>
  );
}
