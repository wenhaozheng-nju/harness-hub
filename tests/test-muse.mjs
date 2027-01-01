import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createMuseSync, createMuseAdapter, resetMuseProbeCacheForTests } from "../server/adapters/muse.mjs";
import { createHubServer } from "../server/index.mjs";

const userPrompt = "Compare the sample artifact";
const reply = "A sample response with a complete ending. ".repeat(90).trim();
const artifact = "https://muse.ai/library/artifacts/example-artifact";

function browserFixture({ fail = false, drift = false, pages, state, document, runtimeUrl = "http://127.0.0.1:19199" } = {}) {
  const calls = [];
  const createJsonResponse = (data, options = {}) => Response.json(data, options);
  const fetchImpl = async (url, opts) => {
    assert.equal(new URL(url).pathname, "/mcp");
    assert.equal(opts.redirect, "error");
    const req = JSON.parse(opts.body);
    calls.push(req);
    if (fail) throw new Error("offline fixture");
    if (req.method === "initialize") {
      return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-03-26" } })}\n\n`, {
        headers: { "Content-Type": "text/event-stream", "mcp-session-id": "fixture" },
      });
    }
    assert.equal(opts.headers["Mcp-Session-Id"], "fixture");
    if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
    const { name, arguments: args } = req.params;
    if (name === "tabs") {
      assert.deepEqual(args, { action: "list" });
      return createJsonResponse({ id: req.id, result: { structuredContent: {
        pages: pages || [{ page: 10, url: "https://muse.ai/", ownership: "user" }],
      } } });
    }
    assert.equal(name, "evaluate_in_page");
    assert.equal(args.page, 10);
    assert.equal(args.code.includes(userPrompt), false);
    const [, offsetRaw, limitRaw] = /, (\d+), (\d+)\);\s*$/.exec(args.code);
    const offset = Number(offsetRaw);
    const limit = Number(limitRaw);
    const evaluation = document ? await runInNewContext(`(async () => {${args.code}})()`, {
      document, location: { origin: "https://muse.ai", pathname: "/" }, crypto: webcrypto, TextEncoder, URL,
    }) : null;
    const src = evaluation ?? state ?? {
      status: "synced",
      hash: createHash("sha256").update(JSON.stringify([reply, [artifact]])).digest("hex"),
      length: reply.length,
      chunk: reply.slice(offset, offset + limit),
      artifactUrls: [artifact + "?example=redacted", "https://muse.ai.example/library/artifacts/example", "javascript:alert(1)"],
    };
    if (drift && offset) src.hash = "b".repeat(64);
    return createJsonResponse({ id: req.id, result: { content: [{ type: "text", text:
      `[UNTRUSTED_PAGE_CONTENT]\n${JSON.stringify(src)}\n[END_UNTRUSTED_PAGE_CONTENT]`,
    }] } });
  };
  const service = createMuseSync({ runtimeFile: "fixture.json", fetchImpl,
    readFileImpl: async () => JSON.stringify({ url: runtimeUrl }) });
  return { service, calls, fetchImpl };
}

test("Muse sync reconstructs a long, matching reply over the local MCP transport", async () => {
  const { service, calls } = browserFixture();
  assert.deepEqual(await service.syncSession({ prompt: userPrompt }), {
    status: "synced", replyText: reply, artifactUrls: [artifact],
  });
  assert.equal(calls.filter((call) => call.params?.name === "evaluate_in_page").length, 3);
});

test("Muse browser evaluation isolates the matching turn and ignores neighboring messages", async () => {
  const row = (role, text) => ({
    innerText: text,
    getAttribute: (name) => name === "data-message-role" ? role : null,
    querySelectorAll: () => [],
  });
  const targetReply = row("assistant", "Visible fallback");
  targetReply.__reactFiberFixture = { memoizedProps: {
    messageActions: { copyContent: "**Full reply**" }, spaceSlug: "example-artifact",
  } };
  const log = { children: [
    row("user", "Earlier sample prompt"), row("assistant", "Earlier sample reply"),
    row("user", `You: ${userPrompt}`), targetReply,
    row("user", "Later sample prompt"), row("assistant", "Later sample reply"),
  ] };
  const document = { querySelector: () => log, querySelectorAll: () => [] };
  const { service } = browserFixture({ document });
  assert.deepEqual(await service.syncSession({ prompt: userPrompt }), {
    status: "synced", replyText: "**Full reply**", artifactUrls: [artifact],
  });
  log.children.push(row("user", `You: ${userPrompt}`));
  assert.deepEqual(await service.syncSession({ prompt: userPrompt }), { status: "ambiguous_prompt" });
});

test("Muse sync discards an incomplete snapshot and never guesses among tabs or prompts", async () => {
  const { service } = browserFixture({ drift: true });
  assert.deepEqual(await service.syncSession({ prompt: userPrompt }), { status: "reply_changed" });
  const { service: ambiguous } = browserFixture({ pages: [
    { page: 10, url: "https://muse.ai/" },
    { page: 11, url: "https://muse.ai/" },
    { page: 12, url: "https://muse.ai/", ownership: "other-agent" },
  ] });
  assert.deepEqual(await ambiguous.syncSession({ prompt: userPrompt }), { status: "ambiguous_tab", pageIds: [10, 11] });
  assert.equal((await ambiguous.syncSession({ prompt: userPrompt, pageId: 10 })).status, "synced");
  const { service: duplicate } = browserFixture({ state: { status: "ambiguous_prompt" } });
  assert.deepEqual(await duplicate.syncSession({ prompt: userPrompt }), { status: "ambiguous_prompt" });
});

test("Muse sync distinguishes disabled, login required, transport offline and untrusted endpoints", async () => {
  assert.deepEqual(await createMuseSync().syncSession({ prompt: userPrompt }), { status: "disabled" });
  const { service: loggedOut, calls } = browserFixture({ pages: [{ page: 10, url: "https://auth.muse.ai/" }] });
  assert.deepEqual(await loggedOut.syncSession({ prompt: userPrompt }), { status: "login_required" });
  assert.equal(calls.filter((call) => call.params?.name === "evaluate_in_page").length, 0);
  const { service: offline } = browserFixture({ fail: true });
  assert.deepEqual(await offline.syncSession({ prompt: userPrompt }), { status: "browseros_offline" });
  const { service: untrusted, calls: untrustedCalls } = browserFixture({ runtimeUrl: "https://example.com/mcp" });
  assert.deepEqual(await untrusted.syncSession({ prompt: userPrompt }), { status: "browseros_offline" });
  assert.equal(untrustedCalls.length, 0);
});

test("configured Muse sync reads through the Hub API and requires a same-origin local request", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "hub-muse-test-"));
  const { calls, fetchImpl } = browserFixture();
  const mock = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const response = await fetchImpl("http://127.0.0.1" + req.url, {
        redirect: "error", headers: { "Mcp-Session-Id": req.headers["mcp-session-id"] },
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    } catch {
      res.writeHead(500).end();
    }
  });
  let hub;
  try {
    await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
    const runtimeFile = path.join(tmp, "browser-runtime.json");
    await writeFile(runtimeFile, JSON.stringify({ url: "http://127.0.0.1:" + mock.address().port }));
    hub = await createHubServer({ host: "127.0.0.1", port: 0, mdns: false, dataDir: tmp,
      museBrowserosRuntimeFile: runtimeFile });
    const origin = new URL(hub.url).origin;
    const syncUrl = origin + "/api/discovery/apps/muse/sync";
    const send = (requestOrigin, host) => fetch(syncUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: requestOrigin, ...(host ? { Host: host } : {}) },
      body: JSON.stringify({ prompt: userPrompt }),
    });
    assert.equal((await send("https://outside.example")).status, 403);
    assert.equal((await send("http://outside.example", "outside.example")).status, 403);
    assert.equal(calls.length, 0);
    const snapshot = await (await fetch(origin + "/api/discovery")).json();
    assert.equal(snapshot.museSyncEnabled, true);
    assert.ok(!JSON.stringify(snapshot).includes(runtimeFile));
    const response = await send(origin);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { status: "synced", replyText: reply, artifactUrls: [artifact] });
  } finally {
    await hub?.stop();
    mock.closeAllConnections();
    await new Promise((resolve) => mock.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});

test("Muse adapter recovers via One-Tap and supports frame-prefixed ARIA refs over BrowserOS run MCP", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "hub-muse-onetap-"));
  try {
    resetMuseProbeCacheForTests();
    const runtimeFile = path.join(tmp, "runtime.json");
    await writeFile(runtimeFile, JSON.stringify({ url: "http://127.0.0.1:19299" }));

    let authenticated = false;
    let submittedPrompt = "";
    let oneTapClicks = 0;

    const fetchImpl = async (url, opts) => {
      assert.equal(new URL(url).pathname, "/mcp");
      const req = JSON.parse(opts.body);
      if (req.method === "initialize") {
        return Response.json(
          { jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-03-26" } },
          { headers: { "mcp-session-id": "run-fixture" } }
        );
      }
      if (req.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (req.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: [{ name: "run" }] } });
      }
      if (req.method === "tools/call") {
        const { name, arguments: args } = req.params;
        if (name !== "run") {
          return Response.json({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "Unknown tool" } });
        }
        const code = String(args?.code || "");
        let value = { ok: true };
        if (code.includes("neo.createTask")) {
          value = { id: "task-1" };
        } else if (code.includes("task.pages()")) {
          value = {
            pages: [
              {
                page: 21,
                url: authenticated ? "https://muse.ai/" : "https://auth.muse.ai/aymh",
                ownership: "mine",
              },
            ],
          };
        } else if (code.includes("oneTapBtn")) {
          oneTapClicks += 1;
          authenticated = true;
          value = { ok: true, status: "authenticated", clicked: true };
        } else if (code.includes("ariaSnapshot")) {
          value = {
            text: authenticated
              ? '- heading "Chat — Muse" [level=1]\n- textbox "Message" [ref=f15e21]'
              : '- heading "登录Muse" [level=1]\n- button "以 demo@example.com 的身份登录" [ref=e49]',
          };
        } else if (code.includes("composer.fill(")) {
          const match = code.match(/composer\.fill\(("[\s\S]*?")\)/);
          submittedPrompt = match ? JSON.parse(match[1]) : "";
          value = { ok: true };
        } else if (code.includes("p.evaluate(")) {
          if (!submittedPrompt) {
            value = { status: "not_found" };
          } else {
            const answer = "Recovered via BrowserOS run One-Tap.";
            value = {
              status: "synced",
              hash: createHash("sha256").update(JSON.stringify([answer, [artifact]])).digest("hex"),
              length: answer.length,
              chunk: answer,
              artifactUrls: [artifact],
            };
          }
        }
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { structuredContent: { value } } });
      }
      throw new Error("Unexpected RPC method");
    };

    const adapter = createMuseAdapter({
      config: { dataDir: tmp, museBrowserosRuntimeFile: runtimeFile },
      fetchImpl,
      pollIntervalMs: 10,
      maxPollAttempts: 3,
    });

    const probeRes = await adapter.probe({ force: true });
    assert.equal(probeRes.online, true);
    assert.equal(probeRes.mode, "browseros-neo");
    assert.equal(oneTapClicks, 1);

    authenticated = false;
    const turn = await adapter.startTurn({
      runId: "run-onetap-1",
      prompt: "Verify public adapter One-Tap",
      museMode: "chat",
      contextPreset: "none",
    });
    await turn.done;
    assert.equal(oneTapClicks, 2);
    assert.match(submittedPrompt, /Verify public adapter One-Tap/);
    const detail = await adapter.getSessionDetail(turn.sessionId);
    assert.match(detail.messages.at(-1).text, /Recovered via BrowserOS run One-Tap/);
  } finally {
    resetMuseProbeCacheForTests();
    await rm(tmp, { recursive: true, force: true });
  }
});
