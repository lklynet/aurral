import { useState } from "react";
import TooltipButton from "../../../components/TooltipButton";
import { Check, Copy } from "../../../components/icons";
import { useToast } from "../../../contexts/ToastContext";
import { copyText } from "../../../utils/shareLink.ts";
import { SettingsRow } from "../SettingsLayout";

export function ConnectAddressRow({ connectUrl, help }: { connectUrl: string; help?: string }) {
  const { showError } = useToast();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    if (!(await copyText(connectUrl))) {
      showError("Couldn't copy the address.");
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <SettingsRow label="Connect address" help={help} stack>
      <code className="settings-code">{connectUrl}</code>
      <TooltipButton
        label={copied ? "Copied" : "Copy Connect address"}
        className="btn btn-ghost btn-icon btn-sm"
        onClick={copy}
      >
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      </TooltipButton>
    </SettingsRow>
  );
}
