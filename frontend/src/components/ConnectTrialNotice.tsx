import { useAurralAccount } from "../contexts/AurralAccountContext";
import type { useConnectTrial } from "../hooks/useConnectTrial.ts";
import TooltipButton from "./TooltipButton";
import { Globe, X } from "./icons";
import "./SidebarSupporter.css";

export function ConnectTrialNotice({
  trial,
  compact = false,
  onOpen,
}: {
  trial: NonNullable<ReturnType<typeof useConnectTrial>>;
  compact?: boolean;
  onOpen?: () => void;
}) {
  const { openManageAccount } = useAurralAccount();
  const open = () => {
    onOpen?.();
    openManageAccount({ focus: "connect", hubOrigin: trial.hubOrigin });
  };

  return (
    <div className="supporter-prompt">
      {compact ? (
        <TooltipButton
          label={`${trial.title}. ${trial.detail}`}
          className="btn btn-ghost btn-icon"
          onClick={open}
        >
          <Globe aria-hidden="true" />
        </TooltipButton>
      ) : (
        <>
          <button type="button" className="supporter-prompt__link" onClick={open}>
            <strong>{trial.title}</strong>
            <span>{trial.detail}</span>
          </button>
          <TooltipButton
            label="Dismiss"
            className="btn btn-ghost btn-icon"
            onClick={() => trial.dismiss()}
          >
            <X aria-hidden="true" />
          </TooltipButton>
        </>
      )}
    </div>
  );
}
