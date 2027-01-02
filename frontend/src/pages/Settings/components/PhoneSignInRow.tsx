import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useCallback, useEffect, useState } from "react";
import { DotLoader } from "../../../components/DotLoader";
import { ModalShell } from "../../../components/PlaylistModals";
import { QrCode } from "../../../components/QrCode";
import { useAuth } from "../../../contexts/AuthContext";
import { useToast } from "../../../contexts/ToastContext";
import { useConnectOffer } from "../../../hooks/useConnectOffer.ts";
import { SettingsLink } from "../../../navigation/settingsRoute";
import { queryKeys } from "../../../queryClient.ts";
import { authClient } from "../../../utils/api/clients/auth.ts";
import { desktop, onThisComputer } from "../../../utils/desktop.ts";
import { phoneSignInLink } from "../../../utils/phoneSignInLink.ts";
import { HOSTED, serverUrl } from "../../../utils/server.ts";
import { SettingsRow } from "../SettingsLayout";
import { mySessionsQuery } from "./mySessionsQuery.ts";

// A code works for ten minutes, so replace it a little earlier.
const NEW_CODE_MS = 9 * 60_000;

const localNetworkAddress = async () => {
  const state = await desktop?.invoke("server:state");
  return state?.status === "running" ? state.networkAddress : null;
};

function PhoneSignInCode({ link }: { link: (code: string) => string }) {
  const code = useQuery({
    queryKey: queryKeys.phoneSignInCode,
    queryFn: () => parseResponse(authClient["pairing-codes"].$post()),
    refetchInterval: NEW_CODE_MS,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: false,
    staleTime: NEW_CODE_MS,
    gcTime: 0,
  });
  if (code.data) return <QrCode value={link(code.data.code)} label="Sign-in code" />;
  if (code.isError) return <p role="alert">Couldn&apos;t make a code. Close this and try again.</p>;
  return <DotLoader size="lg" label="Making a code" />;
}

function PhoneSignInDialog({
  userId,
  link,
  anywhere,
  onClose,
}: {
  userId: number;
  link: (code: string) => string;
  anywhere: boolean;
  onClose: () => void;
}) {
  const { showSuccess } = useToast();
  const sessions = useQuery({ ...mySessionsQuery(userId), refetchInterval: 2000 });
  const ids = sessions.data?.sessions.map(({ id }) => id) ?? [];
  const [before] = useState(ids);
  const { offer } = useConnectOffer(!anywhere);
  const signedIn = ids.some((id) => !before.includes(id));
  useEffect(() => {
    if (!signedIn) return;
    showSuccess("Your phone is signed in.");
    onClose();
  }, [signedIn, onClose, showSuccess]);
  return (
    <ModalShell
      open
      title="Sign in a phone"
      description={`${anywhere ? "Scan" : "Connect your phone to the same network, then scan"} this with its camera. Anyone who scans it can use your account, so keep it private.`}
      onClose={onClose}
    >
      <div className="phone-sign-in">
        <PhoneSignInCode link={link} />
      </div>
      {offer ? (
        <p className="phone-sign-in__offer">
          Want this to work away from home?{" "}
          <SettingsLink to="connect" className="settings-link" onClick={onClose}>
            Try Connect free
          </SettingsLink>
        </p>
      ) : null}
    </ModalShell>
  );
}

export function PhoneSignInRow({
  userId,
  appOrigin,
  connectUrl,
}: {
  userId: number;
  appOrigin?: string | null;
  connectUrl: string | null;
}) {
  const { hasFeature } = useAuth();
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const networkAddress = useQuery({
    queryKey: queryKeys.desktopNetworkAddress,
    queryFn: localNetworkAddress,
    enabled: onThisComputer,
  });
  const link = phoneSignInLink({
    address: networkAddress.data ?? serverUrl(""),
    connectUrl,
    appOrigin,
    hosted: HOSTED,
    hasPairPage: hasFeature("pairPage"),
  });
  return (
    <SettingsRow
      label="Sign in a phone"
      help={link ? "Scan a code with its camera." : <UnreachableHelp />}
    >
      {link ? (
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setOpen(true)}>
          Show code
        </button>
      ) : null}
      {link && open ? (
        <PhoneSignInDialog
          userId={userId}
          link={link}
          anywhere={connectUrl !== null}
          onClose={close}
        />
      ) : null}
    </SettingsRow>
  );
}

function UnreachableHelp() {
  if (onThisComputer) {
    return (
      <>
        Your phone can&apos;t reach this computer yet. Turn on{" "}
        <SettingsLink to="desktop" className="settings-link">
          Share on your network
        </SettingsLink>{" "}
        first.
      </>
    );
  }
  return "Open Aurral at an address your phone can reach to get a code to scan.";
}
