const HOSTED_LOUNGE_KEY = "aurral:lounge-host-id";

/** The Lounge this tab hosts. */
export const readHostedLoungeId = () => {
  try {
    return window.sessionStorage.getItem(HOSTED_LOUNGE_KEY);
  } catch {
    return null;
  }
};

export const writeHostedLoungeId = (id: string | null) => {
  try {
    if (id) window.sessionStorage.setItem(HOSTED_LOUNGE_KEY, id);
    else window.sessionStorage.removeItem(HOSTED_LOUNGE_KEY);
  } catch {}
};
