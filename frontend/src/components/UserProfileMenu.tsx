import { useState, useEffect, useRef } from "react";
import { Link, useLocation } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { SettingsLink } from "../navigation/settingsRoute";
import { BellRinging, Globe, User, Heart, LogOut, ExternalLink, GitHub, Settings } from "./icons";
import { useAuth } from "../contexts/AuthContext";
import { useAurralAccount } from "../contexts/AurralAccountContext";
import { useWrappedSeason } from "../hooks/useWrapped.ts";
import { useStorageHealth } from "../hooks/useStorageHealth";
import { useAfterPaint } from "../hooks/useAfterPaint.ts";
import { queryKeys } from "../queryClient.ts";
import { hubLinkClient } from "../utils/api/clients/hubLink.ts";
import TooltipButton from "./TooltipButton";
import { serverMenuItems } from "./serverMenuItems";
import { HOSTED } from "../utils/server.ts";

function UserProfileMenu() {
  const location = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { authRequired, canLogOut, logout, user } = useAuth();
  const { linkServerAccount, openManageAccount } = useAurralAccount();
  const afterPaint = useAfterPaint();
  const wrappedSeason = useWrappedSeason();
  const { hasFailure: hasStorageFailure } = useStorageHealth({
    enabled:
      (afterPaint || menuOpen) && (user?.role === "admin" || !!user?.permissions?.accessSettings),
  });
  const hubLinkQuery = useQuery({
    queryKey: queryKeys.hubLink(user?.id),
    queryFn: ({ signal }) => parseResponse(hubLinkClient.$get({}, { init: { signal } })),
    enabled: menuOpen && user?.id != null,
  });
  const hubLink = hubLinkQuery.data;
  const showAurralAccount =
    user?.id != null &&
    hubLink != null &&
    (hubLink.available || hubLink.state === "linked" || hubLink.state === "broken");
  const isHubLinked = hubLink?.state === "linked";

  useEffect(() => {
    if (!menuOpen) return undefined;
    const handleClickOutside = (event: MouseEvent) => {
      if (
        menuRef.current &&
        !menuRef.current.contains(event.target instanceof Node ? event.target : null)
      ) {
        setMenuOpen(false);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [menuOpen]);

  const closeMenu = () => setMenuOpen(false);

  return (
    <div ref={menuRef} className="app-profile-menu">
      <TooltipButton
        ref={triggerRef}
        label={hasStorageFailure ? "User menu (storage issues)" : "User menu"}
        onClick={() => setMenuOpen((open) => !open)}
        className={`app-header-link app-profile-menu__trigger${menuOpen ? " is-open" : ""}`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
      >
        <span className="app-profile-menu__icon" aria-hidden="true">
          <User />
          {hasStorageFailure ? <span className="app-profile-menu__alert" /> : null}
        </span>
      </TooltipButton>

      {menuOpen && (
        <div className="app-profile-menu__dropdown" role="menu">
          <ul className="app-profile-menu__list">
            {HOSTED && (
              <>
                {serverMenuItems("app-profile-menu__item", "app-profile-menu__item-icon").map(
                  (item) => (
                    <li role="none" key={item.key} onClick={closeMenu}>
                      {item}
                    </li>
                  ),
                )}
                <li role="separator" className="app-profile-menu__separator" />
              </>
            )}
            {wrappedSeason && (
              <li role="none">
                <Link
                  to="/wrapped"
                  state={{ wrappedFrom: `${location.pathname}${location.search}${location.hash}` }}
                  role="menuitem"
                  className="app-profile-menu__item"
                  onClick={closeMenu}
                >
                  <BellRinging className="app-profile-menu__item-icon" />
                  <span>Your Wrapped</span>
                </Link>
              </li>
            )}
            <li role="none">
              <SettingsLink
                to="profile"
                role="menuitem"
                className="app-profile-menu__item"
                onClick={closeMenu}
              >
                <User className="app-profile-menu__item-icon" />
                <span>Profile</span>
              </SettingsLink>
            </li>
            {showAurralAccount ? (
              <li role="none">
                <button
                  type="button"
                  role="menuitem"
                  className="app-profile-menu__item"
                  onClick={() => {
                    closeMenu();
                    if (isHubLinked) {
                      openManageAccount({ tab: "connect", hubOrigin: hubLink.origin });
                    } else {
                      void linkServerAccount({
                        hubOrigin: hubLink?.origin,
                        forceFresh: hubLink?.state === "broken",
                      });
                    }
                  }}
                >
                  <Globe className="app-profile-menu__item-icon" />
                  <span>
                    {isHubLinked
                      ? `Aurral (@${hubLink.handle})`
                      : hubLink?.state === "broken"
                        ? "Relink Aurral account"
                        : "Sign in to Aurral"}
                  </span>
                </button>
              </li>
            ) : null}
            <li role="none">
              <SettingsLink
                to={hasStorageFailure ? "status" : ""}
                role="menuitem"
                className="app-profile-menu__item"
                onClick={closeMenu}
              >
                <Settings className="app-profile-menu__item-icon" />
                <span>Settings</span>
                {hasStorageFailure ? (
                  <>
                    <span
                      className="app-profile-menu__alert app-profile-menu__alert--item"
                      aria-hidden="true"
                    />
                    <span className="sr-only"> (storage issues)</span>
                  </>
                ) : null}
              </SettingsLink>
            </li>
            <li role="none">
              <a
                href="https://docs.aurral.org/sponsorship/"
                target="_blank"
                rel="noopener noreferrer"
                role="menuitem"
                className="app-profile-menu__item"
                onClick={closeMenu}
              >
                <Heart className="app-profile-menu__item-icon" />
                <span>Donate</span>
                <ExternalLink className="app-profile-menu__item-external" />
              </a>
            </li>
            <li role="none">
              <a
                href="https://github.com/lklynet/aurral"
                target="_blank"
                rel="noopener noreferrer"
                role="menuitem"
                className="app-profile-menu__item"
                onClick={closeMenu}
              >
                <GitHub className="app-profile-menu__item-icon" />
                <span>GitHub</span>
                <ExternalLink className="app-profile-menu__item-external" />
              </a>
            </li>
            {authRequired && canLogOut && (
              <li role="none">
                <button
                  type="button"
                  role="menuitem"
                  className="app-profile-menu__item app-profile-menu__item--danger"
                  onClick={() => {
                    closeMenu();
                    logout();
                  }}
                >
                  <LogOut className="app-profile-menu__item-icon" />
                  <span>Log out</span>
                </button>
              </li>
            )}
          </ul>
        </div>
      )}
    </div>
  );
}

export default UserProfileMenu;
