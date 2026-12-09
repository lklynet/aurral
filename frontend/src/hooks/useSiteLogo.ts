import { useState, useSyncExternalStore } from "react";

const OCTOBER = 9;

const getThemeMode = () =>
  typeof document !== "undefined" && document.documentElement.dataset.theme === "light"
    ? "light"
    : "dark";

const subscribeThemeMode = (onStoreChange: () => void) => {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("aurral:theme-changed", onStoreChange);
  return () => window.removeEventListener("aurral:theme-changed", onStoreChange);
};

export function useSiteLogo() {
  const mode = useSyncExternalStore(subscribeThemeMode, getThemeMode, () => "dark");
  const [isOctober] = useState(() => new Date().getMonth() === OCTOBER);
  return isOctober
    ? {
        src: `${import.meta.env.BASE_URL}arralogo-halloween-${mode}.svg`,
        className: " site-logo--pumpkin",
      }
    : { src: `${import.meta.env.BASE_URL}arralogo.svg`, className: "" };
}
