import { useSiteLogo } from "../hooks/useSiteLogo";

export function SidebarLogo({ gold }: { gold: boolean }) {
  const logo = useSiteLogo();
  return gold ? (
    <span className="sidebar-logo sidebar-logo--gold" aria-hidden="true" />
  ) : (
    <img src={logo.src} alt="" className={`sidebar-logo${logo.className}`} />
  );
}
