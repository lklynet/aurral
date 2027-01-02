export function connectSettingsUrl(address) {
  const typed = address.trim();
  const withScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : `http://${typed}`;
  // Chrome escapes spaces in a host instead of rejecting them.
  if (/\s/.test(typed) || !URL.canParse(withScheme)) return null;
  const url = new URL(withScheme);
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.username = "";
  url.password = "";
  url.search = "?settings=connect";
  url.hash = "";
  return url.href;
}

function setUpTrialDialog() {
  const dialog = document.querySelector(".trial");
  const input = dialog.querySelector("input");
  for (const link of document.querySelectorAll("[data-trial]")) {
    link.addEventListener("click", (event) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      dialog.showModal();
    });
  }
  dialog.querySelector("[data-close]").addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  input.addEventListener("input", () => input.setCustomValidity(""));
  dialog.querySelector("form").addEventListener("submit", (event) => {
    event.preventDefault();
    const url = connectSettingsUrl(input.value);
    if (url) {
      location.assign(url);
      return;
    }
    input.setCustomValidity("Enter an address like http://192.168.1.10:3001");
    input.reportValidity();
  });
}

if (typeof document !== "undefined") setUpTrialDialog();
