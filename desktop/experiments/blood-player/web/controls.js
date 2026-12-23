// Sensitive values stay in host fields, outside Blood snapshots, URLs and accessibility labels.
const { document } = globalThis;
export function promptFields(title, fields, submit = "Save") {
  const dialog = document.createElement("dialog");
  dialog.className = "credentials";
  const form = document.createElement("form");
  const heading = document.createElement("h2");
  heading.id = "secure-title";
  heading.textContent = title;
  dialog.setAttribute("aria-labelledby", heading.id);
  form.append(heading);
  for (const field of fields) {
    const label = document.createElement("label");
    label.textContent = field.label;
    const input = document.createElement("input");
    input.name = field.name;
    input.type = field.readonly ? "text" : "password";
    input.readOnly = !!field.readonly;
    input.value = field.value || "";
    input.autocomplete = field.autocomplete || "off";
    input.required = !field.optional;
    input.spellcheck = false;
    label.append(input);
    form.append(label);
  }
  const actions = document.createElement("div");
  const cancel = document.createElement("button"),
    save = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "Cancel";
  save.type = "submit";
  save.textContent = submit;
  actions.append(cancel, save);
  form.append(actions);
  dialog.append(form);
  document.body.append(dialog);
  return new Promise((resolve) => {
    let result = null;
    form.onsubmit = (event) => {
      event.preventDefault();
      result = Object.fromEntries(new globalThis.FormData(form));
      dialog.close();
    };
    cancel.onclick = () => dialog.close();
    dialog.onclose = () => {
      form.reset();
      dialog.remove();
      resolve(result);
    };
    dialog.showModal();
  });
}
export async function copyText(value) {
  await globalThis.navigator.clipboard.writeText(value);
}
export function openLink(href) {
  if (/^https:\/\//.test(href)) globalThis.open(href, "_blank", "noopener,noreferrer");
}

export function pickFiles(accept, multiple = false) {
  return new Promise((resolve) => {
    const picker = document.createElement("input");
    picker.type = "file";
    picker.accept = accept;
    picker.multiple = multiple;
    picker.onchange = () => resolve([...picker.files]);
    picker.oncancel = () => resolve([]);
    picker.click();
  });
}
export async function importHistory() {
  const files = await pickFiles(".zip,.json", true);
  return files.length ? globalThis.AurralShared.readImportedHistory(files) : null;
}
