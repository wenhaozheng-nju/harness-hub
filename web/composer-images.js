const MIME_TYPES = new Map([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["webp", "image/webp"],
  ["gif", "image/gif"],
]);
const ACCEPTED_TYPES = [...new Set(MIME_TYPES.values())];
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_BYTES = 12 * 1024 * 1024;

const LABELS = {
  add: "添加图片",
  remove: (name) => "移除图片 " + name,
  unsupported: "当前引擎暂不支持发送图片",
  invalid: "请选择 PNG、JPEG、WebP 或 GIF 图片",
  count: "每条消息最多添加 4 张图片",
  size: "单张图片须大于 0 且不超过 5 MiB",
  total: "每条消息的图片合计不能超过 12 MiB",
  readError: "图片读取失败，请重新选择",
};

export function normalizeImageMimeType(rawType) {
  const supplied = String(rawType || "").trim().toLowerCase().split(";", 1)[0];
  if (supplied === "image/jpg") return "image/jpeg";
  return supplied;
}

export function mimeTypeFor(file) {
  const supplied = normalizeImageMimeType(file?.type);
  if (supplied && supplied !== "application/octet-stream") return supplied;
  const name = String(file?.name || "");
  const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  return MIME_TYPES.get(ext) || "";
}

function readData(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1]);
    reader.onerror = () => reject(reader.error);
    reader.onabort = () => reject(new Error("File read aborted"));
    reader.readAsDataURL(file);
  });
}

export function mountComposerImages({ button, input, previews, textarea, dropTarget, getKey, getSupport, unsupportedMessage, notify, labels = LABELS }) {
  const drafts = new Map();
  const doc = button.ownerDocument;
  let busy = false;
  let dragDepth = 0;
  let renderedEntries = [];
  let renderedBusy = false;
  input.accept = ACCEPTED_TYPES.join(",");

  function getUnsupportedMessage() {
    if (typeof unsupportedMessage === "function") return unsupportedMessage() || labels.unsupported;
    if (typeof unsupportedMessage === "string" && unsupportedMessage) return unsupportedMessage;
    return labels.unsupported;
  }

  function update() {
    const entries = drafts.get(getKey()) || [];
    const unsupported = getSupport() === false;
    button.disabled = busy || entries.length >= MAX_IMAGES;
    button.title = unsupported ? getUnsupportedMessage() : labels.add;
    button.setAttribute("aria-label", button.title);
    previews.hidden = entries.length === 0;
    if (renderedBusy === busy && entries.length === renderedEntries.length &&
        entries.every((entry, index) => entry === renderedEntries[index])) return;
    renderedEntries = [...entries];
    renderedBusy = busy;
    previews.replaceChildren(...entries.map((entry) => {
      const card = doc.createElement("figure");
      card.className = "composer-image-preview";
      const image = doc.createElement("img");
      image.src = entry.previewUrl;
      image.alt = entry.name;
      image.decoding = "async";
      const remove = doc.createElement("button");
      remove.type = "button";
      remove.disabled = busy;
      remove.textContent = "×";
      remove.title = labels.remove(entry.name);
      remove.setAttribute("aria-label", remove.title);
      remove.addEventListener("click", () => {
        clear({ key: getKey(), entries: [entry] });
        (previews.querySelector("button") || button).focus();
      });
      card.append(image, remove);
      return card;
    }));
  }

  function add(files) {
    if (busy || files.length === 0) return;
    if (getSupport() === false) {
      notify(getUnsupportedMessage());
      return;
    }
    const key = getKey();
    const entries = drafts.get(key) || [];
    let total = entries.reduce((sum, entry) => sum + entry.file.size, 0);
    const errors = new Set();
    for (const file of files) {
      const mimeType = mimeTypeFor(file);
      if (!ACCEPTED_TYPES.includes(mimeType)) {
        errors.add(labels.invalid);
      } else if (file.size === 0 || file.size > MAX_IMAGE_BYTES) {
        errors.add(labels.size);
      } else if (entries.length >= MAX_IMAGES) {
        errors.add(labels.count);
      } else if (total + file.size > MAX_TOTAL_BYTES) {
        errors.add(labels.total);
      } else {
        const ext = mimeType === "image/jpeg" ? "jpg" : mimeType.split("/")[1];
        entries.push({
          file,
          mimeType,
          name: file.name || "image." + ext,
          previewUrl: URL.createObjectURL(file),
        });
        total += file.size;
      }
    }
    if (entries.length) drafts.set(key, entries);
    update();
    if (errors.size) notify([...errors].join(" · "));
  }

  function snapshot() {
    const key = getKey();
    return { key, entries: [...(drafts.get(key) || [])] };
  }

  function clear({ key, entries }) {
    const current = drafts.get(key) || [];
    for (const entry of entries) URL.revokeObjectURL(entry.previewUrl);
    const remaining = current.filter((entry) => !entries.includes(entry));
    if (remaining.length) drafts.set(key, remaining);
    else drafts.delete(key);
    if (getKey() === key) update();
  }

  async function encode({ entries }) {
    try {
      return await Promise.all(entries.map(async ({ file, mimeType, name }) => ({
        name,
        mimeType,
        data: await readData(file),
      })));
    } catch {
      throw new Error(labels.readError);
    }
  }

  button.addEventListener("click", () => {
    if (getSupport() === false) notify(getUnsupportedMessage());
    else input.click();
  });
  input.addEventListener("change", () => {
    add(Array.from(input.files));
    input.value = "";
  });
  textarea.addEventListener("paste", (event) => {
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const files = Array.from(clipboard.files || []);
    const imageFiles = (files.length ? files : Array.from(clipboard.items || [])
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter(Boolean)).filter((file) => mimeTypeFor(file).startsWith("image/"));
    if (imageFiles.length === 0) return;
    if (!clipboard.getData("text/plain")) event.preventDefault();
    add(imageFiles);
  });

  function draggingFiles(event) {
    return Array.from(event.dataTransfer?.types || []).includes("Files");
  }

  dropTarget.addEventListener("dragenter", (event) => {
    if (!draggingFiles(event)) return;
    event.preventDefault();
    dragDepth += 1;
    dropTarget.classList.add("composer-image-dragover");
  });
  dropTarget.addEventListener("dragover", (event) => {
    if (!draggingFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = busy ? "none" : "copy";
  });
  dropTarget.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropTarget.classList.remove("composer-image-dragover");
  });
  dropTarget.addEventListener("drop", (event) => {
    if (!draggingFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    dropTarget.classList.remove("composer-image-dragover");
    add(Array.from(event.dataTransfer.files));
  });

  update();
  return {
    update,
    snapshot,
    clear,
    clearKey(key) {
      clear({ key, entries: [...(drafts.get(key) || [])] });
    },
    clearAll() {
      for (const entries of drafts.values()) {
        for (const entry of entries) URL.revokeObjectURL(entry.previewUrl);
      }
      drafts.clear();
      update();
    },
    encode,
    setBusy(value) {
      busy = value;
      update();
    },
  };
}
