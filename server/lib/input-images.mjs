import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const MAX_COUNT = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_BYTES = 12 * 1024 * 1024;
const MAX_STORE_BYTES = 512 * 1024 * 1024;
const MAX_STORED_TURNS = 2048;
export const MAX_IMAGE_REQUEST_BYTES = 17 * 1024 * 1024;
export const COPILOT_IMAGE_ONLY_PROMPT = "Please describe the attached images.";

const FORMATS = {
  "image/png": { ext: "png", matches: (b) =>
    b.length >= 45 &&
    b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    b.readUInt32BE(8) === 13 && b.toString("ascii", 12, 16) === "IHDR" &&
    b.toString("ascii", b.length - 8, b.length - 4) === "IEND" &&
    b.readUInt32BE(16) > 0 && b.readUInt32BE(20) > 0 &&
    b.readUInt32BE(16) * b.readUInt32BE(20) <= 50_000_000 },
  "image/jpeg": { ext: "jpg", matches: (b) =>
    b.length >= 16 && b[0] === 255 && b[1] === 216 && b[2] === 255 &&
    b[b.length - 2] === 255 && b[b.length - 1] === 217 },
  "image/gif": { ext: "gif", matches: (b) =>
    b.length >= 14 && ["GIF87a", "GIF89a"].includes(b.toString("ascii", 0, 6)) &&
    b[b.length - 1] === 59 && b.readUInt16LE(6) > 0 && b.readUInt16LE(8) > 0 &&
    b.readUInt16LE(6) * b.readUInt16LE(8) <= 50_000_000 },
  "image/webp": { ext: "webp", matches: (b) =>
    b.length >= 20 && b.toString("ascii", 0, 4) === "RIFF" &&
    b.readUInt32LE(4) + 8 === b.length && b.toString("ascii", 8, 12) === "WEBP" &&
    ["VP8 ", "VP8L", "VP8X"].includes(b.toString("ascii", 12, 16)) },
};

const UPLOAD_ID = /^[a-f0-9]{32}$/;
const IMAGE_FILE = /^[0-3]\.(png|jpg|gif|webp)$/;
export const INPUT_IMAGE_ROUTE = /^\/api\/media\/input\/([a-f0-9]{32})\/([0-3]\.(?:png|jpg|gif|webp))$/;

function httpError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

export function acceptsInputImages(adapter) {
  const support = adapter?.supportsImageInput;
  return (typeof support === "function" ? support() : support) === true;
}

export function stripInputImageMarkers(text) {
  // Codex records localImage labels as text blocks next to the real image.
  return String(text || "").replace(/(?:^|\r?\n)<image name=\[Image #\d+\] path="[^"\r\n]*">\r?\n<\/image>(?=\r?\n|$)/g, "").trim();
}

export function decodeInputImages(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_COUNT) {
    throw httpError("Attach up to 4 images per message / 每条消息最多上传 4 张图片", 400);
  }
  let total = 0;
  return value.map((image, index) => {
    const { mimeType, data } = image || {};
    const format = typeof mimeType === "string" && Object.hasOwn(FORMATS, mimeType) && FORMATS[mimeType];
    if (!format) {
      throw httpError("Use PNG, JPEG, GIF or WebP images / 请选择 PNG、JPEG、GIF 或 WebP 图片", 415);
    }
    if (typeof data !== "string" || !data || data.length % 4 !== 0) {
      throw httpError("Invalid image data / 图片数据无效", 400);
    }
    if (data.length > 4 * Math.ceil(MAX_IMAGE_BYTES / 3)) {
      throw httpError("Each image must be at most 5 MiB / 单张图片不得超过 5 MiB", 413);
    }
    const buffer = Buffer.from(data, "base64");
    if (buffer.length > MAX_IMAGE_BYTES) {
      throw httpError("Each image must be at most 5 MiB / 单张图片不得超过 5 MiB", 413);
    }
    total += buffer.length;
    if (total > MAX_TOTAL_BYTES) {
      throw httpError("Images must total at most 12 MiB / 图片合计不得超过 12 MiB", 413);
    }
    if (buffer.toString("base64") !== data || !format.matches(buffer)) {
      throw httpError("Image contents do not match the selected format / 图片内容与格式不符", 415);
    }
    const name = (typeof image.name === "string" ? image.name.split(/[/\\]/).pop() : "")
      .replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 120);
    return { name: name || "Image " + (index + 1), mimeType, data, buffer, filename: index + "." + format.ext };
  });
}

// Keep only accepted upload metadata in message history. Staging directories are
// private, and files use generated identifiers independent of user-supplied names.
export function createInputImageStore(root) {
  const records = new Map();
  let bytes = 0;

  for (const dir of fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }) : []) {
    if (!dir.isDirectory() || !UPLOAD_ID.test(dir.name)) continue;
    const directory = path.join(root, dir.name);
    try {
      const record = JSON.parse(fs.readFileSync(path.join(directory, "message.json"), "utf8"));
      if (!record.sessionId || !Array.isArray(record.images)) continue;
      records.set(dir.name, record);
      bytes += record.images.reduce((sum, image) => sum + image.bytes, 0);
    } catch (error) {
      const stat = fs.statSync(directory, { throwIfNoEntry: false });
      if (error.code === "ENOENT" && stat && Date.now() - stat.mtimeMs > 24 * 60 * 60 * 1000) {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }
  }

  return {
    stage(images) {
      if (!images.length) return null;
      const size = images.reduce((sum, image) => sum + image.buffer.length, 0);
      if (bytes + size > MAX_STORE_BYTES || records.size >= MAX_STORED_TURNS) {
        throw httpError("Image storage is full. Delete older image conversations to free space / 图片存储已满，请清理旧图片会话", 507);
      }
      const id = crypto.randomBytes(16).toString("hex");
      const directory = path.join(root, id);
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
      fs.mkdirSync(directory, { mode: 0o700 });
      try {
        const inputImages = images.map(({ buffer, filename, ...input }) => {
          const filePath = path.join(directory, filename);
          fs.writeFileSync(filePath, buffer, { mode: 0o600, flag: "wx" });
          return { ...input, filePath };
        });
        const display = images.map(({ name, mimeType, buffer, filename }) => ({
          url: "/api/media/input/" + id + "/" + filename,
          mimeType,
          bytes: buffer.length,
          alt: name,
        }));
        bytes += size;
        // Pending records count against quota but are not served before acceptance.
        records.set(id, null);
        return {
          inputImages,
          display,
          commit({ harness, sessionId, turnId, messageId, text, nativeText, createdAtMs, requirePersistence = false }) {
            if (!sessionId || !records.has(id)) return;
            const record = { harness, sessionId, turnId, id: messageId, text, nativeText, createdAtMs, images: display };
            const temp = path.join(directory, "message.tmp");
            try {
              fs.writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
              fs.renameSync(temp, path.join(directory, "message.json"));
            } catch (error) {
              if (requirePersistence) {
                throw httpError("Could not save uploaded images / 无法保存上传图片", 507);
              }
              // The provider already accepted the turn. Keep the image readable
              // in this process and allow the next update to retry persistence.
              console.error("[harness-hub] Could not persist uploaded image history:", error.code || "storage error");
            }
            records.set(id, record);
          },
          discard() {
            if (!records.has(id) || records.get(id)) return;
            fs.rmSync(directory, { recursive: true, force: true });
            records.delete(id);
            bytes -= size;
          },
        };
      } catch (error) {
        fs.rmSync(directory, { recursive: true, force: true });
        throw error;
      }
    },

    read(id, filename) {
      if (!UPLOAD_ID.test(id) || !IMAGE_FILE.test(filename)) return null;
      const image = records.get(id)?.images.find((item) => item.url === "/api/media/input/" + id + "/" + filename);
      if (!image) return null;
      try {
        const buffer = fs.readFileSync(path.join(root, id, filename));
        return buffer.length === image.bytes ? { buffer, mimeType: image.mimeType } : null;
      } catch {
        return null;
      }
    },

    loadTurnImages(refs, { harness, sessionId, turnId }) {
      if (!Array.isArray(refs) || !refs.length) return [];
      const first = String(refs[0]?.url || "").match(INPUT_IMAGE_ROUTE);
      const record = first ? records.get(first[1]) : null;
      const unavailable = () => httpError("Original images are unavailable. Attach them again / 原图不可用，请重新添加图片。", 410);
      if (record?.harness !== harness || record.sessionId !== sessionId || record.turnId !== turnId ||
          refs.length !== record.images.length) throw unavailable();
      return refs.map((ref, index) => {
        const image = record.images[index];
        if (image.url !== ref?.url) throw unavailable();
        const original = this.read(first[1], image.url.split("/").at(-1));
        if (!original) throw unavailable();
        return { name: image.alt, mimeType: original.mimeType, data: original.buffer.toString("base64") };
      });
    },

    removeSession(harness, sessionId, turnId = "") {
      for (const [id, record] of records) {
        if (record?.harness !== harness || record.sessionId !== sessionId || (turnId && record.turnId !== turnId)) continue;
        fs.rmSync(path.join(root, id), { recursive: true, force: true });
        bytes -= record.images.reduce((sum, image) => sum + image.bytes, 0);
        records.delete(id);
      }
    },

    merge(harness, sessionId, messages, limit) {
      const uploads = [...records.values()].filter((row) => row?.harness === harness && row.sessionId === sessionId);
      if (!uploads.length) return messages;
      const merged = [...messages];
      const used = new Set();
      const oldest = merged[0]?.createdAtMs || 0;
      for (const upload of uploads.sort((a, b) => a.createdAtMs - b.createdAtMs)) {
        const { harness, sessionId, nativeText, ...message } = upload;
        const matching = merged
          .map((item, index) => ({
            item,
            index,
            delta: Math.abs(Number(item.createdAtMs) - message.createdAtMs),
            messageIdMatch: item.id === message.id,
            turnIdMatch: Boolean(message.turnId && item.turnId === message.turnId),
          }))
          .filter(({ item, index, delta, messageIdMatch, turnIdMatch }) => item.role === "user" && !used.has(index) &&
            (messageIdMatch || turnIdMatch ||
              ((!item.turnId || !message.turnId) && delta <= 60_000 &&
                [message.text, nativeText].includes(stripInputImageMarkers(item.text)))))
          .sort((a, b) => b.messageIdMatch - a.messageIdMatch || b.turnIdMatch - a.turnIdMatch || a.delta - b.delta)[0];
        if (matching) {
          merged[matching.index] = { ...matching.item, text: message.text, images: message.images };
          used.add(matching.index);
          continue;
        }
        if (limit && messages.length >= limit && oldest && message.createdAtMs < oldest) continue;
        const next = merged.findIndex((item) => Number(item.createdAtMs) > message.createdAtMs);
        const row = { ...message, role: "user", status: "completed" };
        if (next < 0) merged.push(row);
        else merged.splice(next, 0, row);
        // Keep indexes stable for subsequent matching by excluding rows already
        // backed by one of these uploads.
        used.clear();
        merged.forEach((item, index) => {
          if (item.images?.[0]?.url?.startsWith("/api/media/input/")) used.add(index);
        });
      }
      return limit ? merged.slice(-limit) : merged;
    },
  };
}
