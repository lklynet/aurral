import { useState, useEffect, useRef } from "react";
import { Link, useLocation } from "react-router";
import { SettingsLink } from "../navigation/settingsRoute";
import { BellRinging, User, Heart, LogOut, ExternalLink, GitHub, Settings } from "./icons";
import { useAuth } from "../contexts/AuthContext";
import { useMyProfileLink } from "../hooks/useMyProfileLink.ts";
import { useWrappedSeason } from "../hooks/useWrapped.ts";
import { useStorageHealth } from "../hooks/useStorageHealth";
import { useAfterPaint } from "../hooks/useAfterPaint.ts";
import TooltipButton from "./TooltipButton";
import { serverMenuItems } from "./serverMenuItems";
import { HOSTED } from "../utils/server.ts";

function UserProfileDropdown({
  wrappedFrom,
  wrappedSeason,
  profileLink,
  hasStorageFailure,
  showLogout,
  onClose,
  onLogout,
}: {
  wrappedFrom: string;
  wrappedSeason: boolean;
  profileLink: { path: string; label: string } | null;
  hasStorageFailure: boolean;
  showLogout: boolean;
  onClose: () => void;
  onLogout: () => void;
}) {
  return (
    <div className="app-profile-menu__dropdown" role="menu">
      <ul className="app-profile-menu__list">
        {HOSTED && (
          <>
            {serverMenuItems("app-profile-menu__item", "app-profile-menu__item-icon").map(
              (item) => (
                <li role="none" key={item.key} onClick={onClose}>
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
              state={{ wrappedFrom }}
              role="menuitem"
              className="app-profile-menu__item"
              onClick={onClose}
            >
              <BellRinging className="app-profile-menu__item-icon" />
              <span>Your Wrapped</span>
            </Link>
          </li>
        )}
        {profileLink ? (
          <li role="none">
            <Link
              to={profileLink.path}
              role="menuitem"
              className="app-profile-menu__item"
              onClick={onClose}
            >
              <User className="app-profile-menu__item-icon" />
              <span>{profileLink.label}</span>
            </Link>
          </li>
        ) : null}
        <li role="none">
          <SettingsLink
            to={hasStorageFailure ? "system/storage" : ""}
            role="menuitem"
            className="app-profile-menu__item"
            onClick={onClose}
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
            onClick={onClose}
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
            onClick={onClose}
          >
            <GitHub className="app-profile-menu__item-icon" />
            <span>GitHub</span>
            <ExternalLink className="app-profile-menu__item-external" />
          </a>
        </li>
        {showLogout && (
          <li role="none">
            <button
              type="button"
              role="menuitem"
              className="app-profile-menu__item app-profile-menu__item--danger"
              onClick={() => {
                onClose();
                onLogout();
              }}
            >
              <LogOut className="app-profile-menu__item-icon" />
              <span>Log out</span>
            </button>
          </li>
        )}
      </ul>
    </div>
  );
}

function UserProfileMenu() {
  const location = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { authRequired, canLogOut, logout, user } = useAuth();
  const afterPaint = useAfterPaint();
  const wrappedSeason = useWrappedSeason();
  const { hasFailure: hasStorageFailure } = useStorageHealth({
    enabled:
      (afterPaint || menuOpen) && (user?.role === "admin" || !!user?.permissions.accessSettings),
  });
  const profileLink = useMyProfileLink(menuOpen);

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
        <UserProfileDropdown
          wrappedFrom={`${location.pathname}${location.search}${location.hash}`}
          wrappedSeason={Boolean(wrappedSeason)}
          profileLink={profileLink}
          hasStorageFailure={hasStorageFailure}
          showLogout={authRequired && canLogOut}
          onClose={closeMenu}
          onLogout={logout}
        />
      )}
    </div>
  );
}

export default UserProfileMenu;
