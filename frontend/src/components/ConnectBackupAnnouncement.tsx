import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { useSettingsRoute } from "../navigation/settingsRoute";
import { connectBackupQueryOptions, connectStatusQueryOptions } from "../queryOptions.ts";
import { isConnectOn } from "../utils/connectTrial.ts";
import { serverScoped } from "../utils/server.ts";

const wasDismissed = (key: string) => {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
};

export default function ConnectBackupAnnouncement() {
  const { user, hasFeature } = useAuth();
  const { addToast, removeToast } = useToast();
  const { open } = useSettingsRoute();
  const openRef = useRef(open);
  useEffect(() => {
    openRef.current = open;
  });
  const key = serverScoped(`aurral:connect-backups:${user?.id}`);
  const wanted = user?.role === "admin" && hasFeature("connectBackups") && !wasDismissed(key);
  const { data: connect } = useQuery({ ...connectStatusQueryOptions, enabled: wanted });
  const { data: backup } = useQuery({
    ...connectBackupQueryOptions,
    enabled: wanted && isConnectOn(connect),
  });
  const ready = wanted && backup?.available === true && !backup.enabled;

  useEffect(() => {
    if (!ready) return;
    let closedByApp = false;
    const id = addToast(
      {
        title: "Connect now has nightly backups",
        message: "Saves an encrypted copy of Aurral every night.",
        action: { label: "Set up", onClick: () => openRef.current("system", "Backup") },
        onClose: () => {
          if (closedByApp) return;
          try {
            localStorage.setItem(key, "1");
          } catch {}
        },
        duration: Infinity,
      },
      "info",
    );
    return () => {
      closedByApp = true;
      removeToast(id);
    };
  }, [addToast, key, ready, removeToast]);

  return null;
}
