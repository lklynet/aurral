import { healthClient } from "./api/clients/health.ts";

const isUp = () =>
  healthClient.live.$get().then(
    (res) => res.ok,
    () => false,
  );
const pause = () => new Promise((resolve) => setTimeout(resolve, 1000));

export async function reloadAfterRestart() {
  const deadline = Date.now() + 30_000;
  do await pause();
  while (Date.now() < deadline && (await isUp()));
  do await pause();
  while (!(await isUp()));
  window.location.reload();
}
