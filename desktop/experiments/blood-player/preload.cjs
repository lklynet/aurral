const { ipcRenderer } = require("electron");
const { document, requestAnimationFrame, getComputedStyle, MutationObserver } = globalThis;
const token = ipcRenderer.sendSync("session");
if (token) localStorage.setItem("auth_token", token);
const selector = ".native-library-track__play";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const frame = () =>
  new Promise((resolve) => requestAnimationFrame(() => resolve(performance.now())));
const mark = (event, n) => ipcRenderer.send("mark", event, Math.round(n));
async function measure() {
  let area = document.querySelector(selector);
  while (
    area &&
    !(area.scrollHeight > area.clientHeight && /scroll|auto/.test(getComputedStyle(area).overflowY))
  )
    area = area.parentElement;
  await frame();
  mark(
    1,
    Number(document.body.innerText.match(/Tracks\s+([\d,]+)/)?.[1]?.replaceAll(",", "") || 0),
  );
  await wait(2000);
  await ipcRenderer.invoke("capture", false);
  mark(2, document.querySelectorAll(selector).length);
  if (area) {
    let prev = await frame();
    for (let i = 0; i < 120; i++) {
      area.scrollTop += 30;
      const now = await frame();
      mark(4, (now - prev) * 1000);
      prev = now;
    }
    mark(5, area.scrollTop);
    area.scrollTop = 0;
    await wait(300);
  }
  document.querySelectorAll(selector)[1].click();
  await wait(3000);
  await ipcRenderer.invoke("capture", true);
  mark(
    3,
    Math.max(0, ...Array.from(document.querySelectorAll("audio"), (a) => a.currentTime * 1000)),
  );
  ipcRenderer.send("done");
}
const observer = new MutationObserver(() => {
  if (document.querySelectorAll(selector).length > 1) {
    observer.disconnect();
    void measure();
  }
});
observer.observe(document, { childList: true, subtree: true });
