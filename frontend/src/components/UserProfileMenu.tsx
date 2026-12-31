import { lazy, Suspense, useState } from "react";
import { useLocation } from "react-router";
import { openSettings } from "../navigation/settingsRoute";
import { BellRinging, GitHub, Heart, LogOut, Settings, User, Users } from "./icons";
import { useAuth } from "../contexts/AuthContext";
import { useHasFriendRequests } from "../hooks/useFriends";
import { useMyProfileLink } from "../hooks/useMyProfileLink.ts";
import { useWrappedSeason } from "../hooks/useWrapped.ts";
import { useSupporter } from "../hooks/useSupporter.ts";
import { useStorageHealth } from "../hooks/useStorageHealth";
import { useAfterPaint } from "../hooks/useAfterPaint.ts";
import { groupMenuItems, LibraryItemMenu, type LibraryMenuItem } from "./LibraryItemMenu";
import { serverMenuItems } from "./serverMenuItems";
import { HOSTED } from "../utils/server.ts";

const FriendsDialog = lazy(() =>
  import("./PlayerFriends").then((module) => ({ default: module.FriendsDialog })),
);

const SupporterRecord = () => <span aria-hidden="true" className="app-profile-menu__record" />;

const serversItem: LibraryMenuItem = {
  id: "servers",
  label: "Servers",
  render: ({ closeMenu }) => (
    <div onClick={() => closeMenu()}>
      {serverMenuItems("artist-menu-item server-menu-row__item", "artist-icon-sm")}
    </div>
  ),
};

function useSettingsItem() {
  const location = useLocation();
  return (path: string, group: string | null = null) => {
    const { to, state } = openSettings(location, path);
    return { to, state: { ...state, settingsGroup: group } };
  };
}

function useSupporterItem(enabled: boolean): LibraryMenuItem {
  const { user } = useAuth();
  const settingsItem = useSettingsItem();
  const { data, isLoading } = useSupporter(enabled);
  if (isLoading) return { id: "supporter", label: "\u00a0", disabled: true };
  if (!data?.supporter)
    return {
      id: "supporter",
      label: "Donate",
      icon: Heart,
      href: "https://docs.aurral.org/sponsorship/",
    };
  return {
    id: "supporter",
    label: "Aurral Supporter",
    icon: SupporterRecord,
    ...(user?.role === "admin" ? settingsItem("system", "About") : { disabled: true }),
  };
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

const alertDot = (modifier = "") => (
  <span className={`app-profile-menu__alert${modifier}`} aria-hidden="true" />
);

function useProfileItems({
  opened,
  hasStorageFailure,
  onFriendRequests,
}: {
  opened: boolean;
  hasStorageFailure: boolean;
  onFriendRequests: (() => void) | null;
}) {
  const location = useLocation();
  const { authRequired, canLogOut, logout } = useAuth();
  const wrappedSeason = useWrappedSeason();
  const profileLink = useMyProfileLink(opened);
  const settingsItem = useSettingsItem();
  const supporterItem = useSupporterItem(opened);

  return groupMenuItems(
    [HOSTED && serversItem],
    [
      wrappedSeason && {
        id: "wrapped",
        label: "Your Wrapped",
        icon: BellRinging,
        to: "/wrapped",
        state: { wrappedFrom: `${location.pathname}${location.search}${location.hash}` },
      },
      profileLink && {
        id: "profile",
        label: profileLink.label,
        icon: User,
        to: profileLink.path,
      },
      onFriendRequests && {
        id: "friends",
        label: "Friend requests",
        icon: Users,
        trailing: alertDot(" app-profile-menu__alert--friends"),
        closeBeforeSelect: true,
        onSelect: onFriendRequests,
      },
      {
        id: "settings",
        label: "Settings",
        icon: Settings,
        ...settingsItem(hasStorageFailure ? "system/storage" : ""),
        trailing: hasStorageFailure ? (
          <>
            {alertDot()}
            <span className="sr-only"> (storage issues)</span>
          </>
        ) : null,
      },
      supporterItem,
      { id: "github", label: "GitHub", icon: GitHub, href: "https://github.com/lklynet/aurral" },
      authRequired &&
        canLogOut && {
          id: "logout",
          label: "Log out",
          icon: LogOut,
          closeBeforeSelect: true,
          onSelect: () => logout(),
        },
    ],
  );
}

function UserProfileMenu() {
  const [opened, setOpened] = useState(false);
  const [showFriends, setShowFriends] = useState(false);
  const afterPaint = useAfterPaint();
  const { hasStorageFailure, hasRequests, label } = useProfileAlerts(afterPaint || opened);
  const items = useProfileItems({
    opened,
    hasStorageFailure,
    onFriendRequests: hasRequests ? () => setShowFriends(true) : null,
  });

  return (
    <div className="app-profile-menu">
      <LibraryItemMenu
        label="User"
        triggerLabel={label}
        menuLabel="User menu"
        triggerClassName="app-header-link app-profile-menu__trigger"
        triggerIcon={
          <span className="app-profile-menu__icon" aria-hidden="true">
            <User />
            {hasStorageFailure && alertDot()}
            {!hasStorageFailure && hasRequests && alertDot(" app-profile-menu__alert--friends")}
          </span>
        }
        contextMenu={false}
        onMenuOpen={() => setOpened(true)}
        items={items}
      />
      {showFriends && (
        <Suspense fallback={null}>
          <FriendsDialog open onClose={() => setShowFriends(false)} />
        </Suspense>
      )}
    </div>
  );
}

export default UserProfileMenu;
