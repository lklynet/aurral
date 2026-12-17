const menu = document.querySelector(".menu");
const header = document.querySelector("header");

function closeMenu() {
  menu.setAttribute("aria-expanded", "false");
}

menu.addEventListener("click", () => {
  menu.setAttribute("aria-expanded", String(menu.getAttribute("aria-expanded") !== "true"));
});
header.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && menu.getAttribute("aria-expanded") === "true") {
    closeMenu();
    menu.focus();
  }
});
for (const type of ["click", "focusin"]) {
  document.addEventListener(type, (event) => {
    if (!header.contains(event.target)) closeMenu();
  });
}

const topics = document.querySelectorAll(".topics a");
function selectTopic() {
  const selected = Array.from(topics).find((link) => link.hash === location.hash) ?? topics[0];
  for (const link of topics) {
    if (link === selected) link.setAttribute("aria-current", "true");
    else link.removeAttribute("aria-current");
    document.getElementById(link.hash.slice(1)).hidden = link !== selected;
  }
}
if (topics.length) {
  selectTopic();
  window.addEventListener("hashchange", selectTopic);
  for (const link of topics) {
    link.addEventListener("click", (event) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      history.replaceState(null, "", link.hash);
      selectTopic();
    });
  }
}

function switchPanels(selector, attr, collapsible) {
  const buttons = document.querySelectorAll(selector);
  for (const button of buttons) {
    button.addEventListener("click", () => {
      const open = !collapsible || button.getAttribute(attr) !== "true";
      for (const item of buttons) {
        const active = item === button && open;
        item.setAttribute(attr, String(active));
        document.getElementById(item.getAttribute("aria-controls")).hidden = !active;
      }
    });
  }
}
switchPanels(".tile", "aria-expanded", true);
switchPanels(".prices button", "aria-pressed", false);
