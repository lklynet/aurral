import { useState } from "react";
import { DESKTOP_SERVER_ADDRESS } from "../../../lib/desktop.ts";
import { Check, Plus, X } from "./icons";
import TooltipButton from "./TooltipButton";
import { authClientFor } from "../utils/api/clients/auth.ts";
import {
  activeServer,
  forgetServer,
  readServers,
  serverLabel,
  switchServer,
  type SavedServer,
} from "../utils/server.ts";

function ServerRow({
  server,
  itemClassName,
  iconClassName,
}: {
  server: SavedServer;
  itemClassName: string;
  iconClassName: string;
}) {
  const [removed, setRemoved] = useState(false);
  if (removed) return null;
  const active = server.address === activeServer?.address;
  const label = serverLabel(server);
  return (
    <div className="server-menu-row" role="none">
      <button
        type="button"
        role="menuitemradio"
        aria-checked={active}
        className={itemClassName}
        onClick={() => (active ? undefined : switchServer(server.address))}
      >
        {active ? (
          <Check className={iconClassName} />
        ) : (
          <span className={iconClassName} aria-hidden="true" />
        )}
        <span className="server-menu-item">
          <span className="server-menu-item__host">{label}</span>
          {server.username ? (
            <span className="server-menu-item__user">{server.username}</span>
          ) : null}
        </span>
      </button>
      {active || server.address === DESKTOP_SERVER_ADDRESS ? null : (
        <TooltipButton
          role="menuitem"
          label={`Remove ${label}`}
          className="btn btn-ghost btn-icon btn-xs server-menu-row__remove"
          onClick={(event) => {
            event.stopPropagation();
            forgetServer(server.address);
            if (server.token)
              void authClientFor({ ...server, address: server.connectUrl ?? server.address })
                .logout.$post()
                .catch(() => {});
            setRemoved(true);
          }}
        >
          <X aria-hidden="true" />
        </TooltipButton>
      )}
    </div>
  );
}

export function serverMenuItems(itemClassName: string, iconClassName: string) {
  return [
    ...readServers().servers.map((server) => (
      <ServerRow
        key={server.address}
        server={server}
        itemClassName={itemClassName}
        iconClassName={iconClassName}
      />
    )),
    <button
      key="add"
      type="button"
      role="menuitem"
      className={itemClassName}
      onClick={() => window.location.assign("/connect")}
    >
      <Plus className={iconClassName} />
      <span>Add a server</span>
    </button>,
  ];
}
