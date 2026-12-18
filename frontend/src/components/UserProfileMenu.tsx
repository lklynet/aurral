import { lazy, Suspense, useState, useEffect, useRef } from "react";
import { Link, useLocation } from "react-router";
import { SettingsLink } from "../navigation/settingsRoute";
import { BellRinging, User, Users, Heart, LogOut, ExternalLink, GitHub, Settings } from "./icons";
import { useAuth } from "../contexts/AuthContext";
import { useHasFriendRequests } from "../hooks/useFriends";
import { useMyProfileLink } from "../hooks/useMyProfileLink.ts";
import { useWrappedSeason } from "../hooks/useWrapped.ts";
import { useSupporter } from "../hooks/useSupporter.ts";
import { useStorageHealth } from "../hooks/useStorageHealth";
import { useAfterPaint } from "../hooks/useAfterPaint.ts";
import TooltipButton from "./TooltipButton";
import { serverMenuItems } from "./serverMenuItems";
import { HOSTED } from "../utils/server.ts";

const FriendsDialog = lazy(() =>
  import("./PlayerFriends").then((module) => ({ default: module.FriendsDialog })),
);

function SupporterItem({ onClose }: { onClose: () => void }) {
  const { user } = useAuth();
  const { data, isLoading } = useSupporter();
  if (isLoading)
    return (
      <span className="app-profile-menu__item" aria-hidden="true">
        &nbsp;
      </span>
    );
  if (!data?.supporter)
    return (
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
    );

  const label = (
    <>
      <span aria-hidden="true" className="app-profile-menu__record" />
      Aurral Supporter
    </>
  );
  const className = "app-profile-menu__item app-profile-menu__item--supporter";
  return user?.role === "admin" ? (
    <SettingsLink to="system" group="About" className={className} role="menuitem" onClick={onClose}>
      {label}
    </SettingsLink>
  ) : (
    <span className={className} role="menuitem" aria-disabled="true">
      {label}
    </span>
  );
}

function UserProfileDropdown({
  wrappedFrom,
  wrappedSeason,
  profileLink,
  onFriendRequests,
  hasStorageFailure,
  showLogout,
  onClose,
  onLogout,
}: {
  wrappedFrom: string;
  wrappedSeason: boolean;
  onFriendRequests?: () => void;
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
        {onFriendRequests && (
          <li role="none">
            <button
              type="button"
              role="menuitem"
              className="app-profile-menu__item"
              onClick={onFriendRequests}
            >
              <Users className="app-profile-menu__item-icon" />
              <span>Friend requests</span>
              <span
                className="app-profile-menu__alert app-profile-menu__alert--friends"
                aria-hidden="true"
              />
            </button>
          </li>
        )}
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
                <span className="app-profile-menu__alert" aria-hidden="true" />
                <span className="sr-only"> (storage issues)</span>
              </>
            ) : null}
          </SettingsLink>
        </li>
        <li role="none">
          <SupporterItem onClose={onClose} />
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

function useProfileAlerts(enabled: boolean) {
  const { user } = useAuth();
  const { hasFailure: hasStorageFailure } = useStorageHealth({
    enabled: enabled && (user?.role === "admin" || !!user?.permissions.accessSettings),
  });
  const hasRequests = useHasFriendRequests(enabled);
  const alerts = [
    hasStorageFailure && "storage issues",
    hasRequests && "pending friend requests",
  ].filter(Boolean);
  const label = alerts.length ? `User menu (${alerts.join(", ")})` : "User menu";
  return { hasStorageFailure, hasRequests, label };
}

function UserProfileMenu() {
  const location = useLocation();
  const [open, setOpen] = useState<"menu" | "friends" | null>(null);
  const menuOpen = open === "menu";
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { authRequired, canLogOut, logout } = useAuth();
  const afterPaint = useAfterPaint();
  const wrappedSeason = useWrappedSeason();
  const profileLink = useMyProfileLink(menuOpen);
  const { hasStorageFailure, hasRequests, label } = useProfileAlerts(afterPaint || menuOpen);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const handleClickOutside = (event: MouseEvent) => {
      if (
        menuRef.current &&
        !menuRef.current.contains(event.target instanceof Node ? event.target : null)
      ) {
        setOpen(null);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(null);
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

  const closeMenu = () => setOpen(null);
  const openRequests = () => {
    triggerRef.current?.focus();
    setOpen("friends");
  };

  return (
    <div ref={menuRef} className="app-profile-menu">
      <TooltipButton
        ref={triggerRef}
        label={label}
        onClick={() => setOpen(menuOpen ? null : "menu")}
        className={`app-header-link app-profile-menu__trigger${menuOpen ? " is-open" : ""}`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
      >
        <span className="app-profile-menu__icon" aria-hidden="true">
          <User />
          {hasStorageFailure && <span className="app-profile-menu__alert" />}
          {!hasStorageFailure && hasRequests && (
            <span className="app-profile-menu__alert app-profile-menu__alert--friends" />
          )}
        </span>
      </TooltipButton>

      {menuOpen && (
        <UserProfileDropdown
          wrappedFrom={`${location.pathname}${location.search}${location.hash}`}
          wrappedSeason={Boolean(wrappedSeason)}
          profileLink={profileLink}
          onFriendRequests={hasRequests ? openRequests : undefined}
          hasStorageFailure={hasStorageFailure}
          showLogout={authRequired && canLogOut}
          onClose={closeMenu}
          onLogout={logout}
        />
      )}
      {open === "friends" && (
        <Suspense fallback={null}>
          <FriendsDialog open onClose={closeMenu} />
        </Suspense>
      )}
    </div>
  );
}

export default UserProfileMenu;
