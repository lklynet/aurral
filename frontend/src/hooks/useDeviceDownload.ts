import { Download } from "../components/icons";
import type { LibraryMenuItem } from "../components/LibraryItemMenu";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import { downloadToDevice, type DownloadTarget } from "../utils/deviceDownload.ts";

const formats = [
  ["raw", "Original"],
  ["mp3", "MP3"],
  ["opus", "Opus"],
] as const;

export function useDeviceDownload() {
  const { hasFeature, hasPermission } = useAuth();
  const { showInfo, showError } = useToast();
  const menuItem = (target: DownloadTarget): LibraryMenuItem | null => {
    if (!hasFeature("fileDownloads") || !hasPermission("downloadFiles")) return null;
    return {
      id: "device-download",
      label: "Download to device",
      icon: Download,
      submenuItems: formats.map(([format, label]) => ({
        id: `device-download-${format}`,
        label,
        onSelect: async () => {
          try {
            await downloadToDevice(target, format);
            showInfo("Download requested");
          } catch (error) {
            showError(getApiErrorMessage(error, "Could not start download"));
          }
        },
      })),
    };
  };
  return {
    albumDownloadMenuItem: (albumId: number | string) => menuItem({ albumId }),
    trackDownloadMenuItem: (albumId: number | string, trackId: number | string) =>
      menuItem({ albumId, trackId }),
  };
}
