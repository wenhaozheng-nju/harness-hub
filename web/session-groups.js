const RAIL_PREFS_KEY = "harness_hub_rail_prefs_v1";

export const GROUP_MODES = [
  { id: "project", label: "项目" },
  { id: "custom", label: "分组" },
  { id: "harness", label: "引擎" },
  { id: "time", label: "时间" },
  { id: "flat", label: "平铺" },
];

export const GROUP_COLORS_FALLBACK = [
  { id: "indigo", hex: "#6366f1", label: "靛蓝" },
  { id: "orange", hex: "#f97316", label: "活力橙" },
  { id: "emerald", hex: "#10b981", label: "翡翠绿" },
  { id: "purple", hex: "#a855f7", label: "紫罗兰" },
  { id: "pink", hex: "#ec4899", label: "玫粉" },
  { id: "sky", hex: "#38bdf8", label: "天青" },
  { id: "amber", hex: "#f59e0b", label: "琥珀" },
  { id: "rose", hex: "#f43f5e", label: "绯红" },
];

export function groupColorHex(colorId) {
  const found = GROUP_COLORS_FALLBACK.find((c) => c.id === colorId);
  return found ? found.hex : "#6366f1";
}

export function loadRailPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(RAIL_PREFS_KEY) || "null");
    if (raw && typeof raw === "object") {
      const validMode = GROUP_MODES.some((m) => m.id === raw.groupBy) ? raw.groupBy : "project";
      const collapsed = raw.collapsed && typeof raw.collapsed === "object" ? raw.collapsed : {};
      return { groupBy: validMode, collapsed };
    }
  } catch {}
  return { groupBy: "project", collapsed: {} };
}

export function saveRailPrefs(prefs) {
  try {
    localStorage.setItem(
      RAIL_PREFS_KEY,
      JSON.stringify({
        groupBy: prefs?.groupBy || "project",
        collapsed: prefs?.collapsed || {},
      })
    );
  } catch {}
}

function getTimeBucket(ms, nowMs) {
  const t = Number(ms) || 0;
  if (!t) return { key: "time:older", label: "更早", order: 3 };
  const now = new Date(nowMs);
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startYesterday = startToday - 86_400_000;
  const startWeek = startToday - 6 * 86_400_000;
  if (t >= startToday) return { key: "time:today", label: "今天", order: 0 };
  if (t >= startYesterday) return { key: "time:yesterday", label: "昨天", order: 1 };
  if (t >= startWeek) return { key: "time:week", label: "近 7 天", order: 2 };
  return { key: "time:older", label: "更早", order: 3 };
}

function deriveProjectGroupLabel(s) {
  if (s.projectName) return s.projectName;
  if (s.harness === "muse") return "muse.ai 云端空间";
  if (s.harness === "gemini") return "Gemini";
  if (s.harness === "openclaw") return "Agent: " + (s.agentId || "main");
  if (s.cwd && !String(s.cwd).startsWith("__")) {
    if (/Claude-3p[\\/]scratch-workspaces/i.test(String(s.cwd))) return "Claude 通用工作区";
    const parts = String(s.cwd).split(/[\\/]/).filter(Boolean);
    const leaf = parts[parts.length - 1] || s.cwd;
    return leaf;
  }
  return "通用对话";
}

export function buildSessionGroups(
  sessions,
  {
    groupBy = "project",
    groups = [],
    isRunningFn = (s) => s?.status === "running",
    nowMs = Date.now(),
    harnessLabels = {
      codex: "Codex",
      openclaw: "OpenClaw",
      copilot: "GitHub Copilot",
      antigravity: "反重力 Antigravity",
      muse: "Muse",
      claude: "Claude Code",
      gemini: "Gemini",
      ollama: "Ollama 本地模型",
      demo: "Demo 演示引擎",
    },
  } = {}
) {
  const list = Array.isArray(sessions) ? sessions : [];
  const customGroups = Array.isArray(groups) ? groups : [];
  const customMap = new Map(customGroups.map((g) => [g.id, g]));

  if (groupBy === "flat") {
    return [
      {
        key: "flat:all",
        label: "",
        kind: "flat",
        items: list,
        runningCount: list.filter(isRunningFn).length,
      },
    ];
  }

  const sections = [];
  const runningItems = [];
  const pinnedItems = [];
  const rest = [];

  for (const s of list) {
    if (isRunningFn(s)) {
      runningItems.push(s);
    } else if (s.pinned) {
      pinnedItems.push(s);
    } else {
      rest.push(s);
    }
  }

  if (runningItems.length > 0) {
    sections.push({
      key: "sys:running",
      label: "运行中",
      icon: "●",
      colorHex: "var(--accent)",
      kind: "running",
      items: runningItems,
      runningCount: runningItems.length,
    });
  }

  if (pinnedItems.length > 0) {
    sections.push({
      key: "sys:pinned",
      label: "已置顶",
      icon: "★",
      colorHex: "#f59e0b",
      kind: "pinned",
      items: pinnedItems,
      runningCount: 0,
    });
  }

  if (groupBy === "custom") {
    const byCustom = new Map();
    for (const g of customGroups) byCustom.set(g.id, []);
    const ungrouped = [];
    for (const s of rest) {
      if (s.groupId && byCustom.has(s.groupId)) {
        byCustom.get(s.groupId).push(s);
      } else {
        ungrouped.push(s);
      }
    }
    for (const g of customGroups) {
      const items = byCustom.get(g.id) || [];
      sections.push({
        key: "custom:" + g.id,
        label: g.name,
        icon: g.icon || "📁",
        colorHex: groupColorHex(g.color),
        kind: "custom",
        groupId: g.id,
        isCustomGroup: true,
        items,
        runningCount: 0,
      });
    }
    if (ungrouped.length > 0 || customGroups.length === 0) {
      sections.push({
        key: "custom:ungrouped",
        label: "未分组",
        icon: "○",
        colorHex: "var(--text-3)",
        kind: "ungrouped",
        items: ungrouped,
        runningCount: 0,
      });
    }
    return sections;
  }

  if (groupBy === "project") {
    // Show non-empty custom groups first so assigned custom folders stay visible even in default Project view
    const customBuckets = new Map();
    const projBuckets = new Map();
    for (const s of rest) {
      if (s.groupId && customMap.has(s.groupId)) {
        if (!customBuckets.has(s.groupId)) customBuckets.set(s.groupId, []);
        customBuckets.get(s.groupId).push(s);
      } else {
        const proj = deriveProjectGroupLabel(s);
        if (!projBuckets.has(proj)) projBuckets.set(proj, []);
        projBuckets.get(proj).push(s);
      }
    }
    for (const g of customGroups) {
      const items = customBuckets.get(g.id);
      if (items && items.length > 0) {
        sections.push({
          key: "custom:" + g.id,
          label: g.name,
          icon: g.icon || "📁",
          colorHex: groupColorHex(g.color),
          kind: "custom",
          groupId: g.id,
          isCustomGroup: true,
          items,
          runningCount: 0,
        });
      }
    }
    const projEntries = Array.from(projBuckets.entries()).sort((a, b) => {
      const maxA = Math.max(...a[1].map((x) => Number(x.updatedAtMs) || 0));
      const maxB = Math.max(...b[1].map((x) => Number(x.updatedAtMs) || 0));
      return maxB - maxA || a[0].localeCompare(b[0]);
    });
    for (const [projName, items] of projEntries) {
      sections.push({
        key: "proj:" + projName,
        label: projName,
        icon: projName.startsWith("Agent:")
          ? "🤖"
          : projName.includes("muse.ai")
          ? "✦"
          : projName.includes("Gemini")
          ? "✧"
          : projName.startsWith("Win ·")
          ? "❖"
          : "⌘",
        colorHex: "var(--text-3)",
        kind: "project",
        items,
        runningCount: 0,
      });
    }
    return sections;
  }

  if (groupBy === "harness") {
    const order = ["codex", "openclaw", "copilot", "antigravity", "muse", "claude", "gemini"];
    const colorVars = {
      codex: "var(--c-codex)",
      openclaw: "var(--c-openclaw)",
      copilot: "var(--c-copilot)",
      antigravity: "var(--c-antigravity)",
      muse: "var(--c-muse)",
      claude: "var(--c-claude)",
      gemini: "var(--c-gemini, #4285f4)",
    };
    const buckets = new Map();
    for (const s of rest) {
      const h = s.harness || "codex";
      if (!buckets.has(h)) buckets.set(h, []);
      buckets.get(h).push(s);
    }
    const allHarnesses = [...order];
    for (const h of buckets.keys()) {
      if (!allHarnesses.includes(h)) allHarnesses.push(h);
    }
    for (const h of allHarnesses) {
      const items = buckets.get(h);
      if (!items || !items.length) continue;
      sections.push({
        key: "harness:" + h,
        label: harnessLabels[h] || h,
        icon: "◆",
        colorHex: colorVars[h] || "var(--accent)",
        kind: "harness",
        items,
        runningCount: 0,
      });
    }
    return sections;
  }

  if (groupBy === "time") {
    const buckets = new Map();
    for (const s of rest) {
      const b = getTimeBucket(s.updatedAtMs, nowMs);
      if (!buckets.has(b.key)) buckets.set(b.key, { ...b, items: [] });
      buckets.get(b.key).items.push(s);
    }
    const sorted = Array.from(buckets.values()).sort((a, b) => a.order - b.order);
    for (const b of sorted) {
      sections.push({
        key: b.key,
        label: b.label,
        icon: "◷",
        colorHex: "var(--text-3)",
        kind: "time",
        items: b.items,
        runningCount: 0,
      });
    }
    return sections;
  }

  return sections;
}

const renderedRailChildren = new WeakMap();

export function patchSessionRail(container, rows) {
  const previous = renderedRailChildren.get(container) || new Map();
  const next = new Map();
  const focused = container.ownerDocument.activeElement;
  let replacementFocus;
  let template;
  for (const row of rows) {
    let entry = previous.get(row.key);
    if (!entry || entry.html !== row.html || entry.node.parentNode !== container) {
      template ||= container.ownerDocument.createElement("template");
      template.innerHTML = row.html;
      const node = template.content.firstElementChild;
      if (entry && entry.node.contains(focused)) {
        const index = Array.from(entry.node.querySelectorAll("button")).indexOf(focused);
        replacementFocus = index === -1 ? node : node.querySelectorAll("button")[index] || node;
      }
      entry = { html: row.html, node };
    }
    if (row.collapsed !== undefined) entry.node.classList.toggle("is-collapsed", row.collapsed);
    if (row.children) patchSessionRail(entry.node, row.children);
    next.set(row.key, entry);
  }
  // Remove obsolete nodes before ordering so an unrelated insertion/deletion does not move its neighbours.
  const retained = new Set(Array.from(next.values(), (entry) => entry.node));
  for (const child of Array.from(container.children)) {
    if (!retained.has(child)) child.remove();
  }
  let cursor = container.firstElementChild;
  for (const { node } of next.values()) {
    if (node === cursor) cursor = cursor.nextElementSibling;
    else container.insertBefore(node, cursor);
  }
  renderedRailChildren.set(container, next);
  const restore = replacementFocus || focused;
  if (restore?.isConnected && container.contains(restore) && container.ownerDocument.activeElement !== restore) {
    restore.focus({ preventScroll: true });
  }
}

let activeSharedSheetCleanup = null;

if (typeof window !== "undefined") {
  window.__hhReleaseSharedSheet = ({ keepDom = false } = {}) => {
    if (typeof activeSharedSheetCleanup === "function") {
      activeSharedSheetCleanup({ keepDom });
    }
  };
}

function claimSharedOptionSheet(backdrop, sheet) {
  if (typeof window !== "undefined" && typeof window.__hhCloseOptionPicker === "function") {
    window.__hhCloseOptionPicker({ keepDom: true });
  }
  if (typeof activeSharedSheetCleanup === "function") {
    activeSharedSheetCleanup({ keepDom: false });
  }
  let closed = false;
  let onKeyHandler = null;
  let onBackdropClick = null;

  const release = ({ keepDom = false } = {}) => {
    if (closed) return;
    closed = true;
    if (onKeyHandler && typeof document !== "undefined") {
      document.removeEventListener("keydown", onKeyHandler);
    }
    if (onBackdropClick && backdrop.onclick === onBackdropClick) {
      backdrop.onclick = null;
    }
    if (backdrop.dataset.sheetOwner === "session-groups") {
      delete backdrop.dataset.sheetOwner;
    }
    if (!keepDom) {
      backdrop.classList.add("hidden");
      sheet.innerHTML = "";
      sheet.removeAttribute("style");
    }
    if (activeSharedSheetCleanup === release) {
      activeSharedSheetCleanup = null;
    }
  };

  const bind = (onEscape) => {
    backdrop.dataset.sheetOwner = "session-groups";
    onKeyHandler = (e) => {
      if (backdrop.classList.contains("hidden") || backdrop.dataset.sheetOwner !== "session-groups") {
        release({ keepDom: true });
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        if (typeof onEscape === "function") {
          onEscape();
        } else {
          release({ keepDom: false });
        }
      }
    };
    onBackdropClick = (e) => {
      if (e.target === backdrop) release({ keepDom: false });
    };
    if (typeof document !== "undefined") {
      document.addEventListener("keydown", onKeyHandler);
    }
    backdrop.onclick = onBackdropClick;
  };

  activeSharedSheetCleanup = release;
  return {
    close: () => release({ keepDom: false }),
    bind,
  };
}

export function openSessionGroupDialog({
  session,
  groups = [],
  colors = GROUP_COLORS_FALLBACK,
  anchorEl = null,
  api,
  toast,
  esc,
  onUpdated,
}) {
  const backdrop = document.getElementById("optionPickerBackdrop");
  const sheet = document.getElementById("optionPickerSheet");
  if (!backdrop || !sheet || !session) return;

  let selectedColor = colors[groups.length % colors.length]?.id || "indigo";
  const currentGroupId = session.groupId || "";

  const handle = claimSharedOptionSheet(backdrop, sheet);
  const close = handle.close;

  const render = () => {
    const listHtml =
      (currentGroupId
        ? '<button type="button" class="op-item gm-assign-item" data-assign-group=""><span>移出当前分组（回到默认）</span><span class="gm-tag-muted">清除</span></button>'
        : "") +
      (groups.length
        ? groups
            .map((g) => {
              const isCur = g.id === currentGroupId;
              return (
                '<button type="button" class="op-item gm-assign-item' +
                (isCur ? " is-selected" : "") +
                '" data-assign-group="' +
                esc(g.id) +
                '"><span class="gm-row-main"><i class="gm-dot" style="background:' +
                esc(groupColorHex(g.color)) +
                '"></i><span>' +
                esc(g.name) +
                '</span></span><span class="gm-count">' +
                (isCur ? "✓ 当前" : Number(g.memberCount || 0) + " 条") +
                "</span></button>"
              );
            })
            .join("")
        : '<div class="op-empty">还没有自定义分组，直接在下方新建一个吧</div>');

    const dotsHtml = colors
      .map(
        (c) =>
          '<button type="button" class="gm-color-btn' +
          (c.id === selectedColor ? " is-active" : "") +
          '" data-pick-color="' +
          esc(c.id) +
          '" title="' +
          esc(c.label) +
          '" style="background:' +
          esc(c.hex) +
          '"></button>'
      )
      .join("");

    sheet.innerHTML =
      '<div class="op-head"><span class="op-title">归入分组 · ' +
      esc((session.title || session.id).slice(0, 24)) +
      '</span><button type="button" class="op-close" id="gmCloseBtn" aria-label="关闭">✕</button></div>' +
      '<div class="op-list">' +
      listHtml +
      "</div>" +
      '<form class="gm-create-box" id="gmQuickCreateForm">' +
      '<div class="gm-create-row">' +
      '<input type="text" id="gmNewGroupName" class="op-search" maxlength="32" placeholder="新建分组名称（如：后端重构、线上排障）…" autocomplete="off" />' +
      '<button type="submit" class="gm-create-btn">新建并归入</button>' +
      "</div>" +
      '<div class="gm-colors-row">' +
      dotsHtml +
      "</div>" +
      "</form>";

    sheet.querySelector("#gmCloseBtn")?.addEventListener("click", close);
    sheet.querySelectorAll("[data-pick-color]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedColor = btn.dataset.pickColor;
        sheet.querySelectorAll("[data-pick-color]").forEach((b) => b.classList.toggle("is-active", b === btn));
      });
    });

    sheet.querySelectorAll("[data-assign-group]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const gid = btn.dataset.assignGroup || "";
        btn.disabled = true;
        try {
          const res = await api(
            "/api/sessions/" + encodeURIComponent(session.harness) + "/" + encodeURIComponent(session.id),
            {
              method: "PATCH",
              body: JSON.stringify({ groupId: gid, sessionKey: session.sessionKey || "" }),
            }
          );
          close();
          toast(gid ? "已归入分组「" + (res.groupName || "") + "」" : "已移出自定义分组");
          onUpdated?.(res);
        } catch (err) {
          toast("设置分组失败：" + err.message);
          btn.disabled = false;
        }
      });
    });

    sheet.querySelector("#gmQuickCreateForm")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const input = sheet.querySelector("#gmNewGroupName");
      const name = String(input?.value || "").trim();
      if (!name) return;
      const submitBtn = sheet.querySelector(".gm-create-btn");
      if (submitBtn) submitBtn.disabled = true;
      try {
        const created = await api("/api/groups", {
          method: "POST",
          body: JSON.stringify({ name, color: selectedColor }),
        });
        const gid = created.group?.id || "";
        const assigned = await api(
          "/api/sessions/" + encodeURIComponent(session.harness) + "/" + encodeURIComponent(session.id),
          {
            method: "PATCH",
            body: JSON.stringify({ groupId: gid, sessionKey: session.sessionKey || "" }),
          }
        );
        close();
        toast("已新建并归入分组「" + name + "」");
        onUpdated?.(assigned);
      } catch (err) {
        toast("新建分组失败：" + err.message);
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  };

  render();
  backdrop.classList.remove("hidden");
  positionSheetNearAnchor(sheet, anchorEl);
  handle.bind();
}

export function openGroupManagerDialog({
  groups = [],
  colors = GROUP_COLORS_FALLBACK,
  anchorEl = null,
  api,
  toast,
  esc,
  onUpdated,
}) {
  const backdrop = document.getElementById("optionPickerBackdrop");
  const sheet = document.getElementById("optionPickerSheet");
  if (!backdrop || !sheet) return;

  let localGroups = groups.slice();
  let selectedColor = colors[localGroups.length % colors.length]?.id || "indigo";
  let editingGroupId = "";

  const handle = claimSharedOptionSheet(backdrop, sheet);
  const close = handle.close;

  const render = () => {
    const rowsHtml = localGroups.length
      ? localGroups
          .map((g) => {
            if (g.id === editingGroupId) {
              return (
                '<div class="gm-manage-row is-editing" data-gid="' +
                esc(g.id) +
                '">' +
                '<form class="gm-rename-form" data-rename-form="' +
                esc(g.id) +
                '">' +
                '<i class="gm-dot" style="background:' +
                esc(groupColorHex(g.color)) +
                '"></i>' +
                '<input type="text" id="gmRenameInput" class="gm-rename-input" maxlength="32" value="' +
                esc(g.name) +
                '" autocomplete="off" aria-label="分组新名称" />' +
                '<button type="submit" class="gm-rename-save">保存</button>' +
                '<button type="button" class="gm-rename-cancel" data-rename-cancel="1">取消</button>' +
                "</form>" +
                "</div>"
              );
            }
            return (
              '<div class="gm-manage-row" data-gid="' +
              esc(g.id) +
              '">' +
              '<i class="gm-dot" style="background:' +
              esc(groupColorHex(g.color)) +
              '"></i>' +
              '<span class="gm-manage-name">' +
              esc(g.name) +
              "</span>" +
              '<span class="gm-count">' +
              Number(g.memberCount || 0) +
              " 条</span>" +
              '<button type="button" class="gm-icon-btn" data-rename-gid="' +
              esc(g.id) +
              '" title="重命名">✎</button>' +
              '<button type="button" class="gm-icon-btn danger" data-del-gid="' +
              esc(g.id) +
              '" title="删除分组（保留会话）">✕</button>' +
              "</div>"
            );
          })
          .join("")
      : '<div class="op-empty">暂无自定义分组。创建后可跨七端自由归类会话，删除分组不会影响原有会话。</div>';

    const dotsHtml = colors
      .map(
        (c) =>
          '<button type="button" class="gm-color-btn' +
          (c.id === selectedColor ? " is-active" : "") +
          '" data-pick-color="' +
          esc(c.id) +
          '" title="' +
          esc(c.label) +
          '" style="background:' +
          esc(c.hex) +
          '"></button>'
      )
      .join("");

    sheet.innerHTML =
      '<div class="op-head"><span class="op-title">管理自定义分组</span><button type="button" class="op-close" id="gmCloseBtn" aria-label="关闭">✕</button></div>' +
      '<div class="op-list">' +
      rowsHtml +
      "</div>" +
      '<form class="gm-create-box" id="gmManageCreateForm">' +
      '<div class="gm-create-row">' +
      '<input type="text" id="gmManageNewName" class="op-search" maxlength="32" placeholder="输入新分组名称…" autocomplete="off" />' +
      '<button type="submit" class="gm-create-btn">+ 新建</button>' +
      "</div>" +
      '<div class="gm-colors-row">' +
      dotsHtml +
      "</div>" +
      "</form>";

    sheet.querySelector("#gmCloseBtn")?.addEventListener("click", close);
    sheet.querySelectorAll("[data-pick-color]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedColor = btn.dataset.pickColor;
        sheet.querySelectorAll("[data-pick-color]").forEach((b) => b.classList.toggle("is-active", b === btn));
      });
    });

    sheet.querySelectorAll("[data-rename-gid]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const gid = btn.dataset.renameGid || "";
        if (!gid) return;
        editingGroupId = gid;
        render();
        const input = sheet.querySelector("#gmRenameInput");
        if (input) {
          input.focus();
          try {
            input.select();
          } catch {}
        }
      });
    });

    sheet.querySelector("[data-rename-cancel]")?.addEventListener("click", () => {
      editingGroupId = "";
      render();
    });

    sheet.querySelector("#gmRenameInput")?.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        editingGroupId = "";
        render();
      }
    });

    sheet.querySelector("[data-rename-form]")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const gid = form.dataset.renameForm || "";
      const cur = localGroups.find((g) => g.id === gid);
      const input = form.querySelector("#gmRenameInput");
      const nextName = String(input?.value || "").trim();
      if (!cur || !nextName) return;
      if (nextName === cur.name) {
        editingGroupId = "";
        render();
        return;
      }
      const saveBtn = form.querySelector(".gm-rename-save");
      if (saveBtn) saveBtn.disabled = true;
      try {
        const res = await api("/api/groups/" + encodeURIComponent(gid), {
          method: "PATCH",
          body: JSON.stringify({ name: nextName }),
        });
        localGroups = res.groups || localGroups;
        editingGroupId = "";
        toast("分组已重命名");
        onUpdated?.(localGroups);
        render();
      } catch (err) {
        toast("重命名失败：" + err.message);
        if (saveBtn) saveBtn.disabled = false;
      }
    });

    sheet.querySelectorAll("[data-del-gid]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const gid = btn.dataset.delGid;
        const cur = localGroups.find((g) => g.id === gid);
        if (!cur) return;
        try {
          const res = await api("/api/groups/" + encodeURIComponent(gid), { method: "DELETE" });
          localGroups = res.groups || [];
          toast("已删除分组「" + cur.name + "」（会话已保留）");
          onUpdated?.(localGroups);
          render();
        } catch (err) {
          toast("删除分组失败：" + err.message);
        }
      });
    });

    sheet.querySelector("#gmManageCreateForm")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const input = sheet.querySelector("#gmManageNewName");
      const name = String(input?.value || "").trim();
      if (!name) return;
      try {
        const res = await api("/api/groups", {
          method: "POST",
          body: JSON.stringify({ name, color: selectedColor }),
        });
        localGroups = res.groups || localGroups;
        selectedColor = colors[localGroups.length % colors.length]?.id || "indigo";
        toast("已创建分组「" + name + "」");
        onUpdated?.(localGroups);
        render();
      } catch (err) {
        toast("创建失败：" + err.message);
      }
    });
  };

  render();
  backdrop.classList.remove("hidden");
  positionSheetNearAnchor(sheet, anchorEl);
  handle.bind(() => {
    if (editingGroupId) {
      editingGroupId = "";
      render();
    } else {
      close();
    }
  });
}

function positionSheetNearAnchor(sheet, anchorEl) {
  if (window.innerWidth <= 680) {
    sheet.style.left = "";
    sheet.style.top = "";
    sheet.style.width = "";
    return;
  }
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const width = Math.min(360, vw - 24);
  sheet.style.width = width + "px";
  if (anchorEl && typeof anchorEl.getBoundingClientRect === "function") {
    const rect = anchorEl.getBoundingClientRect();
    let left = rect.left;
    if (left + width > vw - 12) left = Math.max(12, vw - width - 12);
    const estH = Math.min(420, Math.floor(vh * 0.65));
    let top = rect.bottom + 6;
    if (top + estH > vh - 12 && rect.top - estH - 6 > 12) {
      top = Math.max(12, rect.top - estH - 6);
    }
    sheet.style.left = Math.round(left) + "px";
    sheet.style.top = Math.round(top) + "px";
  } else {
    sheet.style.left = Math.round((vw - width) / 2) + "px";
    sheet.style.top = Math.round(Math.max(48, vh * 0.2)) + "px";
  }
}
