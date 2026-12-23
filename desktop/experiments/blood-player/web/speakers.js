// Device names may require permission. Ask only on "Show speakers…" and
// immediately release the stream.
export function speakers(engine, change, notice) {
  const {
    normalizeAudioOutputs,
    readSavedAudioOutput,
    writeSavedAudioOutput,
    resolveSelectedOutputLabel,
  } = globalThis.AurralShared;
  const devices = globalThis.navigator.mediaDevices;
  const sink = engine.getOutputSnapshot().supportsSinkId;
  const picker = sink && typeof devices?.selectAudioOutput === "function";
  let fallback = readSavedAudioOutput()?.label;
  let list = normalizeAudioOutputs([]);
  function show() {
    const { devices: outputs, needsPermission, defaultLabel } = list;
    const { sinkId, airplayAvailable, airplayWireless } = engine.getOutputSnapshot();
    const label = resolveSelectedOutputLabel(sinkId, outputs, fallback);
    const offers = [];
    if (sink) {
      if (sinkId || (!picker && outputs.length))
        offers.push({
          key: "default",
          name: "System default",
          detail: defaultLabel,
          selected: !sinkId,
        });
      if (picker) {
        if (sinkId) offers.push({ key: "choose", name: label, selected: true });
        offers.push({
          key: "choose",
          name: "Choose speaker…",
          detail: sinkId ? "" : defaultLabel || "System default",
        });
      } else if (needsPermission) {
        offers.push({
          key: "permission",
          name: "Show speakers…",
          detail: "Allow access to list devices",
        });
      } else
        for (const [i, d] of outputs.entries()) {
          if (sinkId !== d.id && d.label === defaultLabel) continue;
          offers.push({
            key: "id" + i,
            name: d.label,
            icon: d.kind === "headphones" ? "headphones" : "speaker.wave.2",
            selected: d.id === sinkId,
          });
        }
    }
    if (airplayAvailable)
      offers.push({ key: "airplay", name: "AirPlay", icon: "airplay", selected: airplayWireless });
    change(offers, airplayWireless ? "AirPlay" : label);
  }
  async function refresh() {
    if (sink && devices?.enumerateDevices) {
      try {
        list = normalizeAudioOutputs(await devices.enumerateDevices());
      } catch {
        list = normalizeAudioOutputs([]);
      }
      const { sinkId } = engine.getOutputSnapshot();
      if (
        sinkId &&
        !list.needsPermission &&
        list.devices.length &&
        !list.devices.some((d) => d.id === sinkId)
      ) {
        await apply("", "");
        return;
      }
    }
    show();
  }
  async function apply(id, label) {
    if (!(await engine.setSinkId(id))) return;
    fallback = label;
    writeSavedAudioOutput(id ? { id, label } : null);
    show();
  }
  async function choose(key) {
    try {
      if (key === "airplay") {
        engine.showAirPlayPicker();
        return;
      }
      if (key === "permission") {
        const stream = await devices.getUserMedia({ audio: true });
        for (const t of stream.getTracks()) t.stop();
      } else if (key === "default") await apply("", "");
      else if (key === "choose") {
        const d = await devices.selectAudioOutput();
        if (d) await apply(d.deviceId, d.label);
      } else {
        const d = list.devices[Number(key.slice(2))];
        if (d) await apply(d.id, d.label);
      }
      await refresh();
    } catch (e) {
      if (e.name !== "AbortError")
        notice("Couldn’t switch speakers. Check your audio device permissions.");
    }
  }
  async function start() {
    const saved = readSavedAudioOutput();
    if (sink && saved) {
      try {
        await apply(saved.id, saved.label);
      } catch {
        writeSavedAudioOutput(null);
      }
    }
    engine.subscribeOutput(show);
    devices?.addEventListener("devicechange", refresh);
    await refresh();
  }
  return { start, choose, refresh };
}
