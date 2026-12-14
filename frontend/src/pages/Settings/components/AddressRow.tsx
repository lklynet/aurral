import { useState, type ReactNode } from "react";
import TooltipButton from "../../../components/TooltipButton";
import { Check, Copy } from "../../../components/icons";
import { useToast } from "../../../contexts/ToastContext";
import { copyText } from "../../../utils/shareLink.ts";
import { SettingsRow } from "../SettingsLayout";

export function AddressRow({
  label,
  address,
  help,
  stack = true,
  copyLabel = "Copy address",
}: {
  label: string;
  address: string;
  help?: ReactNode;
  stack?: boolean;
  copyLabel?: string;
}) {
  const { showError } = useToast();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    if (!(await copyText(address))) {
      showError("Couldn't copy to clipboard.");
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <SettingsRow label={label} help={help} stack={stack}>
      <code className="settings-code">{address}</code>
      <TooltipButton
        label={copied ? "Copied" : copyLabel}
        className="btn btn-ghost btn-icon btn-sm"
        onClick={copy}
      >
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      </TooltipButton>
    </SettingsRow>
  );
}
