// Session grouping, pinning, filtering, and Session Rail renderer.
// Pure helpers are Node-importable for deterministic unit testing.

import { createCollator, formatRelativeTime, getLang, t } from "./i18n.js";
import { escapeHtml, shortenHomePath } from "./rich-render.js";

export const GROUP_MODES = ["harness", "group", "project", "time", "flat"];

export function extractProjectName(cwd) {
  const clean = shortenHomePath(cwd).replace(/[\\/]+$/, "");
  if (!clean || clean === "~") return clean || "";
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : clean;
}

export function filterSessions(sessions, { harness = "all", search = "" } = {}) {
  const query = String(search || "").trim().toLowerCase();
  return (Array.isArray(sessions) ? sessions : []).filter((session) => {
    if (!session) return false;
    if (harness && harness !== "all" && session.harness !== harness) return false;
    if (!query) return true;
    const haystack = [
      session.title,
      session.preview,
      session.harness,
      session.model,
      session.cwd,
      session.nodeName,
      session.id
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(query);
  });
}

function getTimeBucketKey(updatedAtMs, nowMs) {
  const ts = Number(updatedAtMs) || 0;
  if (!ts) return "older";
  const now = new Date(nowMs);
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startYesterday = startToday - 86400000;
  const startWeek = startToday - 6 * 86400000;
  if (ts >= startToday) return "today";
  if (ts >= startYesterday) return "yesterday";
  if (ts >= startWeek) return "week";
  return "older";
}

export function groupSessions(sessions, { mode = "harness", groups = [], adapters = [], lang = getLang(), nowMs = Date.now() } = {}) {
  const list = [...(Array.isArray(sessions) ? sessions : [])].sort((a, b) => {
    const timeDiff = (Number(b.updatedAtMs) || 0) - (Number(a.updatedAtMs) || 0);
    if (timeDiff !== 0) return timeDiff;
    return String(a.id || "").localeCompare(String(b.id || ""));
  });

  if (!list.length) return [];

  const pinned = [];
  const active = [];
  const rest = [];

  for (const s of list) {
    if (s.pinned) {
      pinned.push(s);
    } else if (s.status === "running" || s.status === "waiting_input") {
      active.push(s);
    } else {
      rest.push(s);
    }
  }

  const sections = [];
  if (pinned.length) {
    sections.push({ id: "__pinned", label: t("rail.pinned", null, lang), items: pinned, kind: "pinned" });
  }
  if (active.length) {
    sections.push({ id: "__active", label: t("rail.active", null, lang), items: active, kind: "active" });
  }

  if (mode === "flat") {
    if (rest.length) {
      sections.push({ id: "__all", label: t("rail.title", null, lang), items: rest, kind: "flat" });
    }
    return sections;
  }

  const adapterMap = new Map((adapters || []).map((a) => [a.id, a]));
  const groupMap = new Map((groups || []).map((g) => [g.id, g]));
  const buckets = new Map();

  const addToBucket = (key, label, session, order = 0) => {
    if (!buckets.has(key)) {
      buckets.set(key, { id: key, label, items: [], order });
    }
    buckets.get(key).items.push(session);
  };

  for (const s of rest) {
    if (mode === "harness") {
      const adapter = adapterMap.get(s.harness);
      const label = adapter ? adapter.name : (s.harness || "unknown");
      addToBucket("h:" + s.harness, label, s);
    } else if (mode === "group") {
      const grp = s.groupId ? groupMap.get(s.groupId) : null;
      if (grp) {
        addToBucket("g:" + grp.id, grp.name || grp.title || grp.id, s, 0);
      } else {
        addToBucket("g:__none", t("rail.ungrouped", null, lang), s, 999);
      }
    } else if (mode === "project") {
      const proj = extractProjectName(s.cwd);
      addToBucket(
        "p:" + (proj || "__none"),
        proj || t("rail.noProject", null, lang),
        s,
        proj ? 0 : 999
      );
    } else if (mode === "time") {
      const bucket = getTimeBucketKey(s.updatedAtMs, nowMs);
      const orderMap = { today: 1, yesterday: 2, week: 3, older: 4 };
      addToBucket("t:" + bucket, t("rail.time." + bucket, null, lang), s, orderMap[bucket] || 5);
    }
  }

  const collator = createCollator(lang);
  const sortedBuckets = [...buckets.values()].sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order;
    if (mode === "time") return a.order - b.order;
    const latestA = Number(a.items[0]?.updatedAtMs) || 0;
    const latestB = Number(b.items[0]?.updatedAtMs) || 0;
    if (latestB !== latestA) return latestB - latestA;
    return collator.compare(a.label, b.label);
  });

  sections.push(...sortedBuckets);
  return sections;
}

function statusDotClass(status) {
  if (status === "running") return "is-running";
  if (status === "waiting_input") return "is-waiting";
  if (status === "error") return "is-error";
  return "is-idle";
}

export function renderSessionRailList(container, {
  sessions,
  adapters,
  groups,
  activeKey,
  mode,
  harnessFilter,
  searchQuery,
  lang = getLang()
}) {
  if (!container) return;
  const filtered = filterSessions(sessions, { harness: harnessFilter, search: searchQuery });

  if (!sessions || !sessions.length) {
    container.innerHTML = '<div class="rail-empty">' + escapeHtml(t("rail.empty", null, lang)) + "</div>";
    return;
  }

  if (!filtered.length) {
    container.innerHTML = '<div class="rail-empty">' + escapeHtml(t("rail.noMatches", null, lang)) + "</div>";
    return;
  }

  const sections = groupSessions(filtered, { mode, groups, adapters, lang });
  const adapterMap = new Map((adapters || []).map((a) => [a.id, a]));

  container.innerHTML = sections
    .map((sec) => {
      const rows = sec.items
        .map((s) => {
          const key = s.harness + ":" + s.id;
          const isActive = key === activeKey;
          const adapter = adapterMap.get(s.harness);
          const badge = adapter ? adapter.name : s.harness;
          const title = s.title || s.preview || s.id;
          const preview = s.preview && s.preview !== title ? s.preview : shortenHomePath(s.cwd);
          const relTime = formatRelativeTime(s.updatedAtMs || s.createdAtMs, lang);
          const pinLabel = t(s.pinned ? "rail.action.unpin" : "rail.action.pin", null, lang);
          const renameLabel = t("rail.action.rename", null, lang);
          const groupLabel = t("rail.action.group", null, lang);
          const deleteLabel = t("rail.action.delete", null, lang);

          return (
            '<div class="session-item' + (isActive ? " is-active" : "") + (s.unread ? " is-unread" : "") + '" ' +
              'data-session-harness="' + escapeHtml(s.harness) + '" data-session-id="' + escapeHtml(s.id) + '">' +
              '<button type="button" class="session-main-btn" data-select-session="1">' +
                '<div class="session-row-top">' +
                  '<span class="status-dot ' + statusDotClass(s.status) + '" aria-hidden="true"></span>' +
                  '<span class="session-title">' + escapeHtml(title) + "</span>" +
                  '<span class="session-time">' + escapeHtml(relTime) + "</span>" +
                "</div>" +
                '<div class="session-row-meta">' +
                  '<span class="session-harness-chip">' + escapeHtml(badge) + "</span>" +
                  (s.nodeName ? '<span class="session-node-chip">' + escapeHtml(s.nodeName) + "</span>" : "") +
                  (preview ? '<span class="session-preview">' + escapeHtml(preview) + "</span>" : "") +
                "</div>" +
              "</button>" +
              '<div class="session-actions">' +
                '<button type="button" class="icon-mini-btn' + (s.pinned ? " is-pinned" : "") + '" data-session-action="pin" title="' + escapeHtml(pinLabel) + '" aria-label="' + escapeHtml(pinLabel) + '">' +
                  (s.pinned ? "★" : "☆") +
                "</button>" +
                '<button type="button" class="icon-mini-btn" data-session-action="rename" title="' + escapeHtml(renameLabel) + '" aria-label="' + escapeHtml(renameLabel) + '">✎</button>' +
                '<button type="button" class="icon-mini-btn" data-session-action="group" title="' + escapeHtml(groupLabel) + '" aria-label="' + escapeHtml(groupLabel) + '">▤</button>' +
                '<button type="button" class="icon-mini-btn is-danger" data-session-action="delete" title="' + escapeHtml(deleteLabel) + '" aria-label="' + escapeHtml(deleteLabel) + '">✕</button>' +
              "</div>" +
            "</div>"
          );
        })
        .join("");

      return (
        '<section class="rail-section">' +
          '<header class="rail-section-head">' +
            '<span class="rail-section-title">' + escapeHtml(sec.label) + "</span>" +
            '<span class="rail-section-count">' + sec.items.length + "</span>" +
          "</header>" +
          '<div class="rail-section-list">' + rows + "</div>" +
        "</section>"
      );
    })
    .join("");
}

export function renderHarnessFilterPills(container, { adapters, sessions, selected, lang = getLang() }) {
  if (!container) return;
  const seen = new Map();
  for (const adapter of adapters || []) {
    seen.set(adapter.id, adapter.name || adapter.id);
  }
  for (const s of sessions || []) {
    if (s && s.harness && !seen.has(s.harness)) {
      seen.set(s.harness, s.harness);
    }
  }

  const pills = [
    '<button type="button" class="filter-pill' + (selected === "all" ? " is-active" : "") + '" data-harness-filter="all">' +
      escapeHtml(t("rail.allHarnesses", null, lang)) +
    "</button>"
  ];

  for (const [id, name] of seen.entries()) {
    pills.push(
      '<button type="button" class="filter-pill' + (selected === id ? " is-active" : "") + '" data-harness-filter="' + escapeHtml(id) + '">' +
        escapeHtml(name) +
      "</button>"
    );
  }
  container.innerHTML = pills.join("");
}
