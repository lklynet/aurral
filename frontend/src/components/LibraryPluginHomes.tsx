import { useMutation, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import RouteLink from "./RouteLink";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { usePluginPlacements } from "../hooks/usePluginActions.ts";
import { pluginsClient } from "../utils/api/clients/plugins.ts";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import "./PluginSectionList.css";

export default function LibraryPluginHomes() {
  const { hasFeature } = useAuth();
  const placements = usePluginPlacements();
  const qc = useQueryClient();
  const { showSuccess, showError } = useToast();

  const pin = useMutation({
    mutationFn: ({ pluginId, pinned }: { pluginId: string; pinned: boolean }) =>
      parseResponse(
        pluginsClient[":id"].preferences.$put({
          param: { id: pluginId },
          json: { pinned },
        }),
      ),
    onSuccess: (result) => {
      void qc.invalidateQueries({ queryKey: ["plugins"] });
      showSuccess(result.pinned ? "Pinned to sidebar" : "Removed from sidebar");
    },
    onError: (error) => showError(getApiErrorMessage(error, "Couldn't update shortcut")),
  });

  if (!hasFeature("pluginSections")) return null;
  const visible = placements.homes.filter((home) => !home.hidden);
  if (!visible.length) return null;

  const titleCounts = new Map<string, number>();
  for (const home of visible) {
    titleCounts.set(home.title, (titleCounts.get(home.title) ?? 0) + 1);
  }

  return (
    <section className="plugin-homes" aria-label="Plugins">
      <h2 className="artist-section-title--discover">Plugins</h2>
      <div className="plugin-homes__grid">
        {visible.map((home) => {
          const duplicate = (titleCounts.get(home.title) ?? 0) > 1;
          const label = duplicate ? `${home.title} · ${home.pluginName}` : home.title;
          return (
            <div key={home.pluginId} className="plugin-homes__card">
              <RouteLink
                to={`/plugins/${encodeURIComponent(home.pluginId)}/${home.page}`}
                className="plugin-homes__link"
              >
                <span className="plugin-homes__title">{label}</span>
                {home.description ? (
                  <span className="plugin-homes__desc">{home.description}</span>
                ) : null}
              </RouteLink>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={pin.isPending}
                onClick={() => pin.mutate({ pluginId: home.pluginId, pinned: !home.pinned })}
              >
                {home.pinned ? "Pinned" : "Pin"}
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}
