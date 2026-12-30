import { useEffect } from "react";
import { useRegisterSW } from "virtual:pwa-register/react";
import { getServiceWorker } from "../utils/browserCapabilities.ts";

function ReloadPrompt() {
  const {
    needRefresh: [needRefresh, setNeedRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    onRegistered() {},
    onRegisterError() {},
  });

  useEffect(() => {
    const sw = getServiceWorker();
    if (!sw) return undefined;
    const onMessage = (event: MessageEvent<unknown>) => {
      const data = event.data;
      if (
        data &&
        typeof data === "object" &&
        "type" in data &&
        data.type === "AURRAL_PROXY_REAUTH"
      ) {
        window.location.reload();
      }
    };
    sw.addEventListener("message", onMessage);
    return () => sw.removeEventListener("message", onMessage);
  }, []);

  const close = () => {
    setNeedRefresh(false);
  };

  if (!needRefresh) {
    return null;
  }

  return (
    <div className="reload-prompt">
      <div className="reload-prompt__content">
        <p className="reload-prompt__text">Update available.</p>
        <div className="reload-prompt__actions">
          <button
            type="button"
            className="btn btn-primary btn-sm btn--grow"
            onClick={() => updateServiceWorker(true)}
          >
            Reload
          </button>
          <button type="button" className="btn btn-secondary btn-sm btn--grow" onClick={close}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

export default ReloadPrompt;
