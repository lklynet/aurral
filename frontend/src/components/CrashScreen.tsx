import StatePanel from "./StatePanel";

// React has already reported the error to the server's log by the time this shows.
export default function CrashScreen() {
  return (
    <StatePanel
      role="alert"
      heading="h1"
      title="This page stopped working"
      message="Reload to try again."
    >
      <button type="button" className="btn btn-secondary" onClick={() => window.location.reload()}>
        Reload
      </button>
    </StatePanel>
  );
}
