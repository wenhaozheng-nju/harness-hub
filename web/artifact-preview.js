const ARTIFACT_EXT = /\.(?:pdf|mp4|m4v|mov|webm|ogv|mp3|m4a|wav|ogg|opus|flac|html?|txt|md|markdown|csv|tsv|jsonl?|ya?ml|xml|log|rtf|vtt|srt|toml|py|m?js|tsx?|jsx|css|sh|sql|swift|go|rs|java|cpp|c|h|docx?|xlsx?|pptx?|odt|ods|odp|zip|gz|tar|7z|epub|mkv|avi|heic|parquet)$/i;
const TEXT_PREVIEW_BYTES = 256 * 1024;

export function artifactReference(raw, { cwd = "", cachePreview = false, bareName = true } = {}) {
  const ref = String(raw || "").trim();
  if (cachePreview || !ref || ref.startsWith("//") || /[\x00-\x1f\x7f]/.test(ref)) return "";
  const absolute = /^(?:file:\/\/|sandbox:\/mnt\/data\/|\/|~\/|[a-z]:[/\\])/i.test(ref);
  if (!absolute && (!cwd || cwd.startsWith("__") || /^[a-z][a-z\d+.-]*:|^#|\s:/i.test(ref))) return "";
  if (!absolute && !bareName && !/^[^\s/\\]+[/\\]/.test(ref)) return "";
  if (/^\/(?:api|openclaw-native)(?:\/|$)/.test(ref)) return "";
  let named = ref;
  try { named = decodeURIComponent(ref); } catch {}
  return ARTIFACT_EXT.test(named) ? ref : "";
}

export function artifactPreviewButton(ref, labelHtml, esc, { cwd = "" } = {}) {
  return '<button type="button" class="file-link-pill artifact-link" data-artifact-ref="' + esc(ref) +
    '" data-artifact-cwd="' + esc(cwd) + '" title="站内预览">' + labelHtml + "</button>";
}

export function artifactFilename(reference) {
  let name = reference.split(/[/\\]/).pop() || reference;
  try { name = decodeURIComponent(name); } catch {}
  return name;
}

export function bindArtifactPreview() {
  const dialog = document.createElement("dialog");
  dialog.className = "artifact-preview";
  dialog.setAttribute("aria-labelledby", "artifactPreviewTitle");
  dialog.innerHTML = '<header class="artifact-preview-header"><strong id="artifactPreviewTitle"></strong>' +
    '<a class="btn artifact-download" hidden download>下载原文件</a>' +
    '<button type="button" class="btn artifact-close" aria-label="关闭预览" autofocus>关闭</button></header>' +
    '<div class="artifact-preview-body"><div class="artifact-preview-status" role="status"></div>' +
    '<div class="artifact-preview-content"></div></div>';
  document.body.append(dialog);

  const title = dialog.querySelector("#artifactPreviewTitle");
  const content = dialog.querySelector(".artifact-preview-content");
  const notice = dialog.querySelector(".artifact-preview-status");
  const download = dialog.querySelector(".artifact-download");
  const close = dialog.querySelector(".artifact-close");
  let pending;

  function clear() {
    pending?.abort();
    pending = null;
    const player = content.querySelector("video, audio");
    if (player) {
      player.pause();
      player.removeAttribute("src");
      player.load();
    }
    content.replaceChildren();
    download.hidden = true;
    download.removeAttribute("href");
  }

  close.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => { if (!dialog.open) clear(); });
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const bounds = dialog.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right ||
        event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
  });

  async function show(reference, cwd) {
    clear();
    const controller = new AbortController();
    pending = controller;
    const { signal } = controller;
    const filename = artifactFilename(reference);
    title.textContent = filename;
    title.title = reference;
    notice.textContent = "正在读取产物…";
    if (!dialog.open) dialog.showModal();
    const query = new URLSearchParams({ path: reference });
    if (cwd) query.set("cwd", cwd);
    const url = "/api/media/artifact?" + query;

    try {
      const head = await fetch(url, { method: "HEAD", signal, cache: "no-store" });
      if (signal.aborted) return;
      if (!head.ok) {
        const messages = {
          400: "文件路径无效，或缺少会话工作目录。",
          401: "登录已失效，请重新登录后再试。",
          403: "当前文件不在允许预览的目录内，或没有读取权限。",
          404: "找不到这个文件。文件可能已移动，或仍在生成任务所在的设备上。",
          415: "此文件格式暂不受支持。",
        };
        notice.textContent = messages[head.status] || "暂时无法读取这个文件。";
        return;
      }
      download.href = url + "&download=1";
      download.download = filename;
      download.hidden = false;
      notice.textContent = "";
      const type = (head.headers.get("content-type") || "").split(";")[0];
      if (type === "text/plain") {
        const total = Number(head.headers.get("content-length"));
        const response = await fetch(url, {
          signal, cache: "no-store", headers: { Range: "bytes=0-" + (TEXT_PREVIEW_BYTES - 1) },
        });
        if (total === 0 && response.status === 416) {
          notice.textContent = "文件为空。";
          return;
        }
        if (!response.ok) throw new Error("Cannot read preview");
        if (response.status !== 206 && Number(response.headers.get("content-length")) > TEXT_PREVIEW_BYTES) {
          await response.body?.cancel();
          notice.textContent = "文件过大，无法显示文本预览。";
          return;
        }
        const text = await response.text();
        if (signal.aborted) return;
        const pre = document.createElement("pre");
        pre.textContent = text;
        content.append(pre);
        if (total > TEXT_PREVIEW_BYTES) notice.textContent = "预览前 256 KiB，完整内容可下载。";
      } else if (type === "application/pdf" || type === "text/html") {
        const frame = document.createElement("iframe");
        frame.title = filename;
        frame.referrerPolicy = "no-referrer";
        if (type === "text/html") frame.setAttribute("sandbox", "");
        frame.src = url;
        content.append(frame);
      } else if (/^(?:video|audio)\//.test(type)) {
        const player = document.createElement(type.startsWith("video/") ? "video" : "audio");
        player.controls = true;
        player.preload = "metadata";
        player.playsInline = true;
        player.addEventListener("error", () => {
          if (!signal.aborted) notice.textContent = "浏览器无法播放此文件，可以下载原文件。";
        });
        player.src = url;
        content.append(player);
      } else {
        notice.textContent = "此格式可下载原文件。";
      }
    } catch {
      if (!signal.aborted) notice.textContent = "暂时无法读取这个文件，请重试。";
    }
  }

  document.addEventListener("click", (event) => {
    const trigger = event.target.closest?.("[data-artifact-ref]");
    if (!trigger) return;
    event.preventDefault();
    show(trigger.dataset.artifactRef, trigger.dataset.artifactCwd || "");
  });
}
