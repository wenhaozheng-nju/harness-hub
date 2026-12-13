// Discovery, Direct LAN Nodes (mDNS + manual URL), QR Onboarding, and Desktop/Web Apps Launcher.
// LAN nodes auto-discover over mDNS and connect directly with their available harnesses and apps.

import { formatDateTime, getLang, pickLocalized, t } from "./i18n.js";
import { copyTextToClipboard, escapeHtml, sanitizeUrl } from "./rich-render.js";

function renderChipList(items, cls = "chip") {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (!list.length) return "";
  return list.map((item) => '<span class="' + cls + '">' + escapeHtml(item) + "</span>").join("");
}

export function createDiscoveryViewController({
  containerEl,
  apiFetch,
  openModal,
  closeModal,
  showToast,
  getSnapshot,
  setSnapshot,
  onLaunchHarness,
  getActiveHandoffContext,
  onDiscoveryChanged
}) {
  let scanning = false;

  async function rescan(fresh = true) {
    scanning = true;
    render();
    try {
      const data = await apiFetch("/api/discovery?fresh=" + (fresh ? "1" : "0"));
      setSnapshot(data);
      if (typeof onDiscoveryChanged === "function") await onDiscoveryChanged(data);
    } catch (err) {
      showToast(err?.message || String(err), "error");
    } finally {
      scanning = false;
      render();
    }
  }

  async function openQrModal() {
    openModal({
      title: t("qr.title"),
      subtitle: t("qr.subtitle"),
      bodyHtml: '<div class="panel-empty">' + escapeHtml(t("common.loading")) + "</div>"
    });
    try {
      const data = await apiFetch("/api/discovery/qr");
      const url = data?.url || "";
      const safeSvg = typeof data?.svg === "string" && data.svg.trim().startsWith("<svg") ? data.svg : "";
      const bodyHtml = url
        ? '<div class="qr-card">' +
            (safeSvg
              ? '<div class="qr-svg-wrap">' + safeSvg + "</div>"
              : (data?.ascii ? '<pre class="qr-ascii">' + escapeHtml(data.ascii) + "</pre>" : "")) +
            '<div class="qr-url-row">' +
              '<code class="qr-url-code">' + escapeHtml(url) + "</code>" +
              '<button type="button" class="btn btn-primary btn-sm" data-copy-qr-url="' + escapeHtml(url) + '">' + escapeHtml(t("qr.copyUrl")) + "</button>" +
            "</div>" +
          "</div>"
        : '<div class="panel-empty">' + escapeHtml(t("qr.unavailable")) + "</div>";

      openModal({
        title: t("qr.title"),
        subtitle: t("qr.subtitle"),
        bodyHtml,
        onMount(modalRoot) {
          const btn = modalRoot.querySelector("[data-copy-qr-url]");
          if (btn) {
            btn.addEventListener("click", async () => {
              const ok = await copyTextToClipboard(btn.getAttribute("data-copy-qr-url") || "");
              showToast(ok ? t("chat.copied") : t("chat.copyFailed"), ok ? "info" : "error");
            });
          }
        }
      });
    } catch (err) {
      openModal({
        title: t("qr.title"),
        subtitle: t("qr.subtitle"),
        bodyHtml: '<div class="panel-empty">' + escapeHtml(err?.message || t("qr.unavailable")) + "</div>"
      });
    }
  }

  function openManualNodeModal() {
    openModal({
      title: t("manualNode.title"),
      subtitle: t("manualNode.subtitle"),
      bodyHtml:
        '<form class="modal-form" data-manual-node-form="1">' +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("manualNode.url")) + "</span>" +
            '<input class="field-input" type="url" name="url" required placeholder="' + escapeHtml(t("manualNode.urlPlaceholder")) + '">' +
          "</label>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("manualNode.name")) + "</span>" +
            '<input class="field-input" type="text" name="name" placeholder="' + escapeHtml(t("manualNode.namePlaceholder")) + '">' +
          "</label>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("manualNode.token")) + "</span>" +
            '<input class="field-input" type="password" name="token" autocomplete="off" placeholder="' + escapeHtml(t("manualNode.tokenPlaceholder")) + '">' +
          "</label>" +
          '<div class="modal-actions">' +
            '<button type="button" class="btn btn-ghost" data-close-modal="1">' + escapeHtml(t("common.cancel")) + "</button>" +
            '<button type="submit" class="btn btn-primary">' + escapeHtml(t("manualNode.submit")) + "</button>" +
          "</div>" +
        "</form>",
      onMount(modalRoot) {
        const form = modalRoot.querySelector("[data-manual-node-form]");
        if (!form) return;
        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          const url = String(form.elements.url?.value || "").trim();
          const name = String(form.elements.name?.value || "").trim();
          const token = String(form.elements.token?.value || "").trim();
          if (!/^https?:\/\//i.test(url)) {
            showToast(t("manualNode.invalidUrl"), "error");
            return;
          }
          const submitBtn = form.querySelector('button[type="submit"]');
          if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.textContent = t("manualNode.connecting");
          }
          try {
            const payload = { url };
            if (name) payload.name = name;
            if (token) payload.token = token;
            const res = await apiFetch("/api/discovery/nodes/manual", {
              method: "POST",
              body: JSON.stringify(payload)
            });
            closeModal();
            showToast(t("manualNode.success", { name: res?.node?.name || name || url }));
            await rescan(true);
          } catch (err) {
            showToast(err?.message || String(err), "error");
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.textContent = t("manualNode.submit");
            }
          }
        });
      }
    });
  }

  function openCustomAppModal() {
    openModal({
      title: t("customApp.title"),
      bodyHtml:
        '<form class="modal-form" data-custom-app-form="1">' +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("customApp.name")) + "</span>" +
            '<input class="field-input" type="text" name="name" required placeholder="' + escapeHtml(t("customApp.namePlaceholder")) + '">' +
          "</label>" +
          '<div class="form-row-2">' +
            '<label class="form-field">' +
              '<span>' + escapeHtml(t("customApp.kind")) + "</span>" +
              '<select class="field-select" name="kind">' +
                '<option value="web">' + escapeHtml(t("customApp.kindWeb")) + "</option>" +
                '<option value="desktop">' + escapeHtml(t("customApp.kindDesktop")) + "</option>" +
                '<option value="hybrid">' + escapeHtml(t("customApp.kindHybrid")) + "</option>" +
              "</select>" +
            "</label>" +
            '<label class="form-field">' +
              '<span>' + escapeHtml(t("customApp.connectorType")) + "</span>" +
              '<select class="field-select" name="connectorType">' +
                '<option value="launcher">launcher</option>' +
                '<option value="official-api">official-api</option>' +
                '<option value="mcp">mcp</option>' +
                '<option value="webhook">webhook</option>' +
              "</select>" +
            "</label>" +
          "</div>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("customApp.webUrl")) + "</span>" +
            '<input class="field-input" type="url" name="webUrl" placeholder="https://example.com">' +
          "</label>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("customApp.deepLink")) + "</span>" +
            '<input class="field-input" type="text" name="deepLink" placeholder="cursor://">' +
          "</label>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("customApp.descEn")) + "</span>" +
            '<input class="field-input" type="text" name="descEn">' +
          "</label>" +
          '<label class="form-field">' +
            '<span>' + escapeHtml(t("customApp.descZh")) + "</span>" +
            '<input class="field-input" type="text" name="descZh">' +
          "</label>" +
          '<div class="modal-actions">' +
            '<button type="button" class="btn btn-ghost" data-close-modal="1">' + escapeHtml(t("common.cancel")) + "</button>" +
            '<button type="submit" class="btn btn-primary">' + escapeHtml(t("customApp.save")) + "</button>" +
          "</div>" +
        "</form>",
      onMount(modalRoot) {
        const form = modalRoot.querySelector("[data-custom-app-form]");
        if (!form) return;
        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          const name = String(form.elements.name?.value || "").trim();
          if (!name) return;
          const descEn = String(form.elements.descEn?.value || "").trim() || name;
          const descZh = String(form.elements.descZh?.value || "").trim() || descEn;
          const payload = {
            name,
            kind: form.elements.kind?.value || "web",
            connectorType: form.elements.connectorType?.value || "launcher",
            webUrl: String(form.elements.webUrl?.value || "").trim() || undefined,
            deepLink: String(form.elements.deepLink?.value || "").trim() || undefined,
            description: { en: descEn, zh: descZh },
            capabilities: ["context-handoff"],
            custom: true
          };
          try {
            await apiFetch("/api/discovery/apps", {
              method: "POST",
              body: JSON.stringify(payload)
            });
            closeModal();
            showToast(t("discovery.appSaved"));
            await rescan(true);
          } catch (err) {
            showToast(err?.message || String(err), "error");
          }
        });
      }
    });
  }

  function render() {
    if (!containerEl) return;
    const lang = getLang();
    const snap = getSnapshot() || {};
    const host = snap.host || {};
    const localHarnesses = Array.isArray(snap.localHarnesses) ? snap.localHarnesses : [];
    const lanPeers = Array.isArray(snap.lanPeers) ? snap.lanPeers : [];
    const apps = Array.isArray(snap.apps) ? snap.apps : [];
    const lanUrls = Array.isArray(host.lanUrls) ? host.lanUrls : [];

    const hostCardHtml =
      '<section class="host-summary-card">' +
        '<div class="host-summary-top">' +
          '<div>' +
            '<div class="section-eyebrow">' + escapeHtml(t("discovery.hostCardTitle")) + "</div>" +
            '<h3>' + escapeHtml(host.instanceName || host.hostname || t("app.name")) + "</h3>" +
            '<div class="host-meta-row">' +
              (host.platform ? '<span class="pill">' + escapeHtml(host.platform + (host.arch ? "/" + host.arch : "")) + "</span>" : "") +
              (host.nodeVersion ? '<span class="pill">Node ' + escapeHtml(host.nodeVersion) + "</span>" : "") +
              '<span class="pill pill-accent">' + escapeHtml(host.mode === "node" ? t("status.nodeMode") : t("status.hubMode")) + "</span>" +
              (snap.scannedAt ? '<span class="meta-muted">' + escapeHtml(t("discovery.scannedAt", { time: formatDateTime(snap.scannedAt, lang) })) + "</span>" : "") +
            "</div>" +
          "</div>" +
          '<div class="view-header-actions">' +
            '<button type="button" class="btn btn-secondary" data-disc-rescan="1"' + (scanning ? " disabled" : "") + ">" +
              escapeHtml(scanning ? t("discovery.scanning") : t("discovery.rescan")) +
            "</button>" +
            '<button type="button" class="btn btn-primary" data-disc-qr="1">' + escapeHtml(t("discovery.qrButton")) + "</button>" +
          "</div>" +
        "</div>" +
        '<div class="host-lan-urls">' +
          '<span class="meta-muted">' + escapeHtml(t("discovery.lanUrls")) + ":</span> " +
          (lanUrls.length
            ? lanUrls.map((u) => '<code class="inline-url">' + escapeHtml(u) + "</code>").join(" ")
            : '<span class="meta-muted">' + escapeHtml(t("discovery.noLanUrls")) + "</span>") +
        "</div>" +
      "</section>";

    const localCardsHtml = localHarnesses.length
      ? localHarnesses
          .map((h) => {
            const avail = Boolean(h.available);
            const running = Boolean(h.running);
            const modelsCount = Array.isArray(h.models) ? h.models.length : 0;
            const noteText = pickLocalized(h.noteI18n || h.note, lang);
            return (
              '<article class="entity-card' + (avail ? " is-ready" : " is-muted") + '">' +
                '<div class="entity-card-head">' +
                  '<div>' +
                    '<h4>' + escapeHtml(h.name || h.id) + "</h4>" +
                    '<div class="entity-sub">' + escapeHtml([h.category, h.version].filter(Boolean).join(" · ")) + "</div>" +
                  "</div>" +
                  '<span class="status-badge ' + (running ? "is-good" : (avail ? "is-info" : "is-muted")) + '">' +
                    escapeHtml(running ? t("status.running") : (avail ? t("status.available") : t("status.unavailable"))) +
                  "</span>" +
                "</div>" +
                '<div class="entity-meta">' +
                  (h.safeDefaultMode ? '<span class="chip">' + escapeHtml(h.safeDefaultMode) + "</span>" : "") +
                  (modelsCount ? '<span class="chip">' + escapeHtml(t("discovery.modelsCount", { count: modelsCount }, lang)) + "</span>" : "") +
                  (h.endpoint ? '<span class="chip chip-mono">' + escapeHtml(h.endpoint) + "</span>" : "") +
                "</div>" +
                (noteText ? '<p class="entity-desc">' + escapeHtml(noteText) + "</p>" : "") +
                '<div class="entity-actions">' +
                  '<button type="button" class="btn btn-sm ' + (avail ? "btn-primary" : "btn-ghost") + '" data-launch-harness="' + escapeHtml(h.id) + '"' + (avail ? "" : " disabled") + ">" +
                    escapeHtml(t("discovery.launch")) +
                  "</button>" +
                "</div>" +
              "</article>"
            );
          })
          .join("")
      : '<div class="panel-empty">' + escapeHtml(t("launchpad.noHarnesses")) + "</div>";

    const lanCardsHtml = lanPeers.length
      ? lanPeers
          .map((peer) => {
            const online = peer.online !== false;
            const peerHarnesses = Array.isArray(peer.harnesses) ? peer.harnesses : [];
            const peerApps = Array.isArray(peer.apps) ? peer.apps : [];
            const peerName = peer.name || peer.host || peer.nodeId;
            const addr = peer.host ? peer.host + (peer.port ? ":" + peer.port : "") : (peer.url || "");
            return (
              '<article class="entity-card is-ready">' +
                '<div class="entity-card-head">' +
                  '<div>' +
                    '<h4>' + escapeHtml(peerName) + "</h4>" +
                    '<div class="entity-sub">' + escapeHtml([addr, peer.os, peer.source].filter(Boolean).join(" · ")) + "</div>" +
                  "</div>" +
                  '<span class="status-badge ' + (online ? "is-good" : "is-muted") + '">' +
                    escapeHtml(online ? t("status.connected") : t("status.offline")) +
                  "</span>" +
                "</div>" +
                (peerHarnesses.length
                  ? '<div class="entity-group-row">' +
                      '<span class="entity-group-label">' + escapeHtml(t("discovery.harnessesLabel")) + "</span>" +
                      '<div class="entity-meta">' +
                        peerHarnesses
                          .map((hid) => {
                            const remoteId = "remote:" + peer.nodeId + ":" + hid;
                            return '<button type="button" class="chip-btn" data-launch-harness="' + escapeHtml(remoteId) + '" data-fallback-harness="' + escapeHtml(hid) + '">' + escapeHtml(hid) + " ↗</button>";
                          })
                          .join("") +
                      "</div>" +
                    "</div>"
                  : "") +
                (peerApps.length
                  ? '<div class="entity-group-row">' +
                      '<span class="entity-group-label">' + escapeHtml(t("discovery.appsLabel")) + "</span>" +
                      '<div class="entity-meta">' + renderChipList(peerApps, "chip") + "</div>" +
                    "</div>"
                  : "") +
                '<div class="entity-actions">' +
                  '<button type="button" class="btn btn-ghost btn-sm is-danger-text" data-remove-node="' + escapeHtml(peer.nodeId) + '" data-remove-node-name="' + escapeHtml(peerName) + '">' +
                    escapeHtml(t("discovery.removeNode")) +
                  "</button>" +
                "</div>" +
              "</article>"
            );
          })
          .join("")
      : '<div class="panel-empty">' + escapeHtml(t("discovery.noLanPeers")) + "</div>";

    const appCardsHtml = apps
      .map((app) => {
        const desc = pickLocalized(app.description, lang);
        const safeWeb = sanitizeUrl(app.webUrl || "");
        const safeDeep = app.deepLink && /^[a-z][a-z0-9+.-]*:\/\//i.test(app.deepLink) ? app.deepLink : "";
        const launchTarget = (app.installed && safeDeep) ? safeDeep : safeWeb;
        const statusText = app.running
          ? t("status.running")
          : (app.installed ? t("status.installed") : t("status.webOnly"));
        const statusCls = app.running ? "is-good" : (app.installed ? "is-info" : "is-muted");

        return (
          '<article class="entity-card">' +
            '<div class="entity-card-head">' +
              '<div>' +
                '<h4>' + escapeHtml(app.name || app.id) + "</h4>" +
                '<div class="entity-sub">' + escapeHtml([app.kind, app.connectorType].filter(Boolean).join(" · ")) + "</div>" +
              "</div>" +
              '<span class="status-badge ' + statusCls + '">' + escapeHtml(statusText) + "</span>" +
            "</div>" +
            (desc ? '<p class="entity-desc">' + escapeHtml(desc) + "</p>" : "") +
            '<div class="entity-meta">' + renderChipList(app.capabilities, "chip") + "</div>" +
            '<div class="entity-actions">' +
              (launchTarget
                ? '<a class="btn btn-primary btn-sm" href="' + escapeHtml(launchTarget) + '"' +
                    (/^https?:\/\//i.test(launchTarget) ? ' target="_blank" rel="noopener noreferrer"' : "") + ">" +
                    escapeHtml(t("discovery.openApp")) + " ↗</a>"
                : "") +
              '<button type="button" class="btn btn-secondary btn-sm" data-copy-app-handoff="' + escapeHtml(app.name || app.id) + '">' +
                escapeHtml(t("discovery.copyHandoff")) +
              "</button>" +
              (app.custom
                ? '<button type="button" class="btn btn-ghost btn-sm is-danger-text" data-remove-app="' + escapeHtml(app.id) + '" data-remove-app-name="' + escapeHtml(app.name || app.id) + '">' +
                    escapeHtml(t("discovery.removeApp")) +
                  "</button>"
                : "") +
            "</div>" +
          "</article>"
        );
      })
      .join("");

    containerEl.innerHTML =
      '<div class="page-shell">' +
        '<header class="page-header">' +
          '<div>' +
            '<h1>' + escapeHtml(t("discovery.title")) + "</h1>" +
            '<p class="page-subtitle">' + escapeHtml(t("discovery.subtitle")) + "</p>" +
          "</div>" +
        "</header>" +
        hostCardHtml +
        '<section class="page-section">' +
          '<div class="section-head">' +
            '<h2>' + escapeHtml(t("discovery.section.localHarnesses")) + "</h2>" +
            '<span class="section-count">' + localHarnesses.length + "</span>" +
          "</div>" +
          '<div class="card-grid">' + localCardsHtml + "</div>" +
        "</section>" +
        '<section class="page-section">' +
          '<div class="section-head">' +
            '<div class="section-head-left">' +
              '<h2>' + escapeHtml(t("discovery.section.lanPeers")) + "</h2>" +
              '<span class="section-count">' + lanPeers.length + "</span>" +
            "</div>" +
            '<button type="button" class="btn btn-secondary btn-sm" data-open-manual-node="1">' +
              escapeHtml(t("discovery.addManualNode")) +
            "</button>" +
          "</div>" +
          '<div class="card-grid">' + lanCardsHtml + "</div>" +
        "</section>" +
        '<section class="page-section">' +
          '<div class="section-head">' +
            '<div class="section-head-left">' +
              '<h2>' + escapeHtml(t("discovery.section.apps")) + "</h2>" +
              '<span class="section-count">' + apps.length + "</span>" +
            "</div>" +
            '<button type="button" class="btn btn-secondary btn-sm" data-open-custom-app="1">' +
              escapeHtml(t("discovery.addCustomApp")) +
            "</button>" +
          "</div>" +
          '<div class="card-grid">' + appCardsHtml + "</div>" +
        "</section>" +
      "</div>";
  }

  if (containerEl) {
    containerEl.addEventListener("click", async (e) => {
      if (e.target.closest("[data-disc-rescan]")) {
        await rescan(true);
        return;
      }
      if (e.target.closest("[data-disc-qr]")) {
        await openQrModal();
        return;
      }
      if (e.target.closest("[data-open-manual-node]")) {
        openManualNodeModal();
        return;
      }
      if (e.target.closest("[data-open-custom-app]")) {
        openCustomAppModal();
        return;
      }
      const launchBtn = e.target.closest("[data-launch-harness]");
      if (launchBtn) {
        const id = launchBtn.getAttribute("data-launch-harness") || "";
        const fallback = launchBtn.getAttribute("data-fallback-harness") || "";
        if (typeof onLaunchHarness === "function") onLaunchHarness(id, fallback);
        return;
      }
      const remNodeBtn = e.target.closest("[data-remove-node]");
      if (remNodeBtn) {
        const nodeId = remNodeBtn.getAttribute("data-remove-node") || "";
        const nodeName = remNodeBtn.getAttribute("data-remove-node-name") || nodeId;
        openModal({
          title: t("discovery.removeNode"),
          bodyHtml:
            '<p class="modal-confirm-text">' + escapeHtml(t("discovery.confirmRemoveNode", { name: nodeName })) + "</p>" +
            '<div class="modal-actions">' +
              '<button type="button" class="btn btn-ghost" data-close-modal="1">' + escapeHtml(t("common.cancel")) + "</button>" +
              '<button type="button" class="btn btn-danger" data-confirm-remove-node="1">' + escapeHtml(t("common.confirm")) + "</button>" +
            "</div>",
          onMount(modalRoot) {
            const btn = modalRoot.querySelector("[data-confirm-remove-node]");
            if (btn) {
              btn.addEventListener("click", async () => {
                try {
                  await apiFetch("/api/discovery/nodes/" + encodeURIComponent(nodeId), { method: "DELETE" });
                  closeModal();
                  showToast(t("discovery.nodeRemoved"));
                  await rescan(true);
                } catch (err) {
                  showToast(err?.message || String(err), "error");
                }
              });
            }
          }
        });
        return;
      }
      const copyBtn = e.target.closest("[data-copy-app-handoff]");
      if (copyBtn) {
        const appName = copyBtn.getAttribute("data-copy-app-handoff") || "App";
        const ctx = typeof getActiveHandoffContext === "function" ? getActiveHandoffContext(appName) : { text: "", hasSession: false };
        const ok = await copyTextToClipboard(ctx.text);
        if (!ok) {
          showToast(t("chat.copyFailed"), "error");
        } else {
          showToast(t(ctx.hasSession ? "discovery.handoffCopied" : "discovery.handoffEmpty", { app: appName }));
        }
        return;
      }
      const remAppBtn = e.target.closest("[data-remove-app]");
      if (remAppBtn) {
        const appId = remAppBtn.getAttribute("data-remove-app") || "";
        const appName = remAppBtn.getAttribute("data-remove-app-name") || appId;
        openModal({
          title: t("discovery.removeApp"),
          bodyHtml:
            '<p class="modal-confirm-text">' + escapeHtml(t("discovery.confirmRemoveApp", { name: appName })) + "</p>" +
            '<div class="modal-actions">' +
              '<button type="button" class="btn btn-ghost" data-close-modal="1">' + escapeHtml(t("common.cancel")) + "</button>" +
              '<button type="button" class="btn btn-danger" data-confirm-remove-app="1">' + escapeHtml(t("common.delete")) + "</button>" +
            "</div>",
          onMount(modalRoot) {
            const btn = modalRoot.querySelector("[data-confirm-remove-app]");
            if (btn) {
              btn.addEventListener("click", async () => {
                try {
                  await apiFetch("/api/discovery/apps/" + encodeURIComponent(appId), { method: "DELETE" });
                  closeModal();
                  showToast(t("discovery.appRemoved"));
                  await rescan(true);
                } catch (err) {
                  showToast(err?.message || String(err), "error");
                }
              });
            }
          }
        });
      }
    });
  }

  return {
    render,
    rescan,
    openQrModal,
    openManualNodeModal
  };
}
