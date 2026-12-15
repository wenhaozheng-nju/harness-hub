import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileAtomicSync } from "./platform.mjs";

export const DEFAULT_META_FILE = path.join(os.homedir(), ".harness-hub", "session-meta.json");

export const GROUP_COLORS = [
  { id: "indigo", hex: "#6366f1", label: "Indigo" },
  { id: "orange", hex: "#f97316", label: "Orange" },
  { id: "emerald", hex: "#10b981", label: "Emerald" },
  { id: "purple", hex: "#a855f7", label: "Purple" },
  { id: "pink", hex: "#ec4899", label: "Pink" },
  { id: "sky", hex: "#38bdf8", label: "Sky" },
  { id: "amber", hex: "#f59e0b", label: "Amber" },
  { id: "rose", hex: "#f43f5e", label: "Rose" },
];

const VALID_COLOR_IDS = new Set(GROUP_COLORS.map((c) => c.id));

function normalizeColor(color) {
  const c = String(color || "").trim().toLowerCase();
  return VALID_COLOR_IDS.has(c) ? c : "indigo";
}

function normalizeIcon(icon) {
  const s = String(icon || "").trim();
  return s ? Array.from(s).slice(0, 2).join("") : "📁";
}

function httpErr(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export function createSessionMetaStore(filePath = DEFAULT_META_FILE) {
  const metaFile = path.resolve(filePath);

  function emptyState() {
    return { version: 1, groups: [], sessions: {} };
  }

  function load() {
    try {
      if (!fs.existsSync(metaFile)) return emptyState();
      const raw = JSON.parse(fs.readFileSync(metaFile, "utf8"));
      if (!raw || typeof raw !== "object") return emptyState();
      const groups = Array.isArray(raw.groups)
        ? raw.groups
            .filter((g) => g && typeof g.id === "string" && typeof g.name === "string" && g.name.trim())
            .map((g, i) => ({
              id: String(g.id),
              name: String(g.name).trim().slice(0, 32),
              color: normalizeColor(g.color),
              icon: normalizeIcon(g.icon),
              order: Number.isFinite(Number(g.order)) ? Number(g.order) : i,
              createdAtMs: Number(g.createdAtMs) || Date.now(),
            }))
            .sort((a, b) => a.order - b.order || a.createdAtMs - b.createdAtMs)
        : [];
      const groupIds = new Set(groups.map((g) => g.id));
      const sessions = {};
      if (raw.sessions && typeof raw.sessions === "object") {
        for (const [k, v] of Object.entries(raw.sessions)) {
          if (!v || typeof v !== "object") continue;
          const title = typeof v.title === "string" ? v.title.trim().slice(0, 120) : "";
          const titleSource = ["auto", "native"].includes(v.titleSource) ? v.titleSource : "";
          const pinned = Boolean(v.pinned);
          const groupId = typeof v.groupId === "string" && groupIds.has(v.groupId) ? v.groupId : "";
          if (!title && !titleSource && !pinned && !groupId) continue;
          sessions[k] = {
            title,
            ...(titleSource ? { titleSource } : {}),
            ...(v.titleRefined === true ? { titleRefined: true } : {}),
            pinned,
            groupId,
            updatedAtMs: Number(v.updatedAtMs) || Date.now(),
          };
        }
      }
      return { version: 1, groups, sessions };
    } catch {
      return emptyState();
    }
  }

  let state = load();

  function save() {
    try {
      writeFileAtomicSync(metaFile, JSON.stringify(state, null, 2) + "\n", {
        mode: 0o600,
        dirMode: 0o700,
      });
    } catch {
      // Ignore write failures in read-only test contexts.
    }
  }

  function groupMap() {
    const map = new Map();
    for (const g of state.groups) map.set(g.id, g);
    return map;
  }

  function listGroups() {
    const counts = new Map();
    for (const rec of Object.values(state.sessions)) {
      if (rec?.groupId) {
        counts.set(rec.groupId, (counts.get(rec.groupId) || 0) + 1);
      }
    }
    return state.groups
      .slice()
      .sort((a, b) => a.order - b.order || a.createdAtMs - b.createdAtMs)
      .map((g) => ({
        ...g,
        memberCount: counts.get(g.id) || 0,
      }));
  }

  function createGroup({ name, color, icon } = {}) {
    const cleanName = String(name || "").trim().slice(0, 32);
    if (!cleanName) throw httpErr("Group name is required", 400);
    if (state.groups.some((g) => g.name.toLowerCase() === cleanName.toLowerCase())) {
      throw httpErr("Group already exists: " + cleanName, 400);
    }
    const maxOrder = state.groups.reduce((m, g) => Math.max(m, Number(g.order) || 0), -1);
    const group = {
      id: "grp_" + crypto.randomBytes(4).toString("hex"),
      name: cleanName,
      color: normalizeColor(color || GROUP_COLORS[state.groups.length % GROUP_COLORS.length].id),
      icon: normalizeIcon(icon),
      order: maxOrder + 1,
      createdAtMs: Date.now(),
    };
    state.groups.push(group);
    save();
    return { ...group, memberCount: 0 };
  }

  function updateGroup(id, { name, color, icon, order } = {}) {
    const idx = state.groups.findIndex((g) => g.id === id);
    if (idx < 0) throw httpErr("Group not found", 404);
    const cur = state.groups[idx];
    let nextName = cur.name;
    if (name !== undefined) {
      const cleanName = String(name || "").trim().slice(0, 32);
      if (!cleanName) throw httpErr("Group name is required", 400);
      if (state.groups.some((g) => g.id !== id && g.name.toLowerCase() === cleanName.toLowerCase())) {
        throw httpErr("Group already exists: " + cleanName, 400);
      }
      nextName = cleanName;
    }
    state.groups[idx] = {
      ...cur,
      name: nextName,
      color: color !== undefined ? normalizeColor(color) : cur.color,
      icon: icon !== undefined ? normalizeIcon(icon) : cur.icon,
      order: order !== undefined && Number.isFinite(Number(order)) ? Number(order) : cur.order,
    };
    state.groups.sort((a, b) => a.order - b.order || a.createdAtMs - b.createdAtMs);
    save();
    return listGroups().find((g) => g.id === id);
  }

  function deleteGroup(id) {
    const idx = state.groups.findIndex((g) => g.id === id);
    if (idx < 0) throw httpErr("Group not found", 404);
    state.groups.splice(idx, 1);
    for (const [key, rec] of Object.entries(state.sessions)) {
      if (rec?.groupId === id) {
        if (rec.pinned || rec.title || rec.titleSource) {
          state.sessions[key] = { ...rec, groupId: "", updatedAtMs: Date.now() };
        } else {
          delete state.sessions[key];
        }
      }
    }
    save();
    return { ok: true, deletedId: id };
  }

  function sessionMetaKey(harness, id) {
    return String(harness || "").trim() + ":" + String(id || "").trim();
  }

  function getSessionOrg(harness, id) {
    const key = sessionMetaKey(harness, id);
    const rec = state.sessions[key];
    if (!rec) {
      return { title: "", pinned: false, groupId: null, groupName: "", groupColor: "", groupIcon: "" };
    }
    const grp = rec.groupId ? groupMap().get(rec.groupId) : null;
    return {
      title: rec.title || "",
      pinned: Boolean(rec.pinned),
      groupId: grp ? grp.id : null,
      groupName: grp ? grp.name : "",
      groupColor: grp ? grp.color : "",
      groupIcon: grp ? grp.icon : "",
    };
  }

  function getSessionTitleState(harness, id) {
    const rec = state.sessions[sessionMetaKey(harness, id)];
    return {
      title: rec?.title || "",
      source: rec?.titleSource || (rec?.title ? "manual" : ""),
      refined: rec?.titleRefined === true,
    };
  }

  function setSessionOrg(harness, id, { title, titleSource, titleRefined, pinned, groupId } = {}) {
    if (!harness || !id) throw httpErr("Session harness and id are required", 400);
    const key = sessionMetaKey(harness, id);
    const cur = state.sessions[key] || { title: "", pinned: false, groupId: "" };

    let nextGroupId = cur.groupId || "";
    if (groupId !== undefined) {
      const cleanGid = groupId === null ? "" : String(groupId).trim();
      if (cleanGid && !state.groups.some((g) => g.id === cleanGid)) {
        throw httpErr("Target group does not exist", 400);
      }
      nextGroupId = cleanGid;
    }
    const nextTitle =
      title !== undefined ? String(title || "").trim().slice(0, 120) : cur.title || "";
    const nextTitleSource = title === undefined ? cur.titleSource : titleSource;
    const nextTitleRefined = title === undefined ? cur.titleRefined : titleRefined === true;
    const nextPinned = pinned !== undefined ? Boolean(pinned) : Boolean(cur.pinned);

    if (!nextTitle && !nextTitleSource && !nextPinned && !nextGroupId) {
      delete state.sessions[key];
    } else {
      state.sessions[key] = {
        title: nextTitle,
        ...(nextTitleSource ? { titleSource: nextTitleSource } : {}),
        ...(nextTitleRefined ? { titleRefined: true } : {}),
        pinned: nextPinned,
        groupId: nextGroupId,
        updatedAtMs: Date.now(),
      };
    }
    save();
    return getSessionOrg(harness, id);
  }

  function decorateSession(session) {
    if (!session || !session.harness || !session.id) return session;
    const org = getSessionOrg(session.harness, session.id);
    return {
      ...session,
      title: session.nativeTitle && getSessionTitleState(session.harness, session.id).source === "auto"
        ? session.nativeTitle
        : org.title || session.title || "",
      pinned: org.pinned || Boolean(session.pinned),
      groupId: org.groupId,
      groupName: org.groupName,
      groupColor: org.groupColor,
      groupIcon: org.groupIcon,
    };
  }

  function decorateSessions(list) {
    if (!Array.isArray(list)) return [];
    return list.map(decorateSession);
  }

  function removeSessionOrg(harness, id) {
    const key = sessionMetaKey(harness, id);
    if (state.sessions[key]) {
      delete state.sessions[key];
      save();
    }
  }

  return {
    metaFile,
    listGroups,
    createGroup,
    updateGroup,
    deleteGroup,
    getSessionOrg,
    getSessionTitleState,
    setSessionOrg,
    decorateSession,
    decorateSessions,
    removeSessionOrg,
  };
}
