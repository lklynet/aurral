import { useId, useState, type FormEvent } from "react";
import { useAuth } from "../contexts/AuthContext.tsx";
import { DotLoader } from "../components/DotLoader.tsx";
import { ModalBackdrop } from "../components/ModalBackdrop.tsx";
import { pairWithServer } from "../hosted/pairing.ts";
import { useModalDialog } from "../hooks/useModalDialog.ts";
import { activeServer, updateActiveServer } from "../utils/server.ts";

function CodeDialog({ address, onClose }: { address: string; onClose: () => void }) {
  const titleId = useId();
  const inputId = useId();
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const { dialogRef, handleBackdropClick } = useModalDialog({
    open: true,
    onClose,
    closeDisabled: busy,
  });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    const result = await pairWithServer(address, code);
    if ("error" in result) {
      setBusy(false);
      setError(result.error);
      return;
    }
    const { token, username } = result.server;
    updateActiveServer({ token, username });
    window.location.reload();
  };

  return (
    <ModalBackdrop onClick={handleBackdropClick}>
      <form className="artist-modal" onSubmit={(event) => void submit(event)}>
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
        >
          <h2 id={titleId} className="artist-modal__title">
            Sign in with a code
          </h2>
          <p className="artist-modal__subcopy">
            On your phone or computer, open this server and go to Settings &gt; Profile &gt;
            Devices.
          </p>
          <label htmlFor={inputId} className="sr-only">
            Code
          </label>
          <input
            id={inputId}
            className="input input--tall"
            placeholder="XXXXX-XXXXX"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={12}
            required
            value={code}
            onChange={(event) => {
              setCode(event.target.value);
              setError("");
            }}
          />
          {error ? (
            <p className="artist-modal__error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="artist-modal__actions">
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? <DotLoader size="sm" label={null} /> : null}
              Sign in
            </button>
          </div>
        </div>
      </form>
    </ModalBackdrop>
  );
}

/** For servers whose sign-in needs a browser, and for anyone who'd rather not type a password. */
export function CodeSignIn() {
  const { hasFeature } = useAuth();
  const [open, setOpen] = useState(false);
  if (!activeServer || !hasFeature("pairing")) return null;
  return (
    <>
      <button
        type="button"
        className="btn btn-ghost account-methods__local"
        onClick={() => setOpen(true)}
      >
        Sign in with a code
      </button>
      {open ? <CodeDialog address={activeServer.address} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
