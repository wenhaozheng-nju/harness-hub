#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const playwright = process.env.HARNESS_HUB_PLAYWRIGHT || 'playwright-core';
function resolveShowcaseBrowser() {
  if (process.env.HARNESS_HUB_BROWSER) return process.env.HARNESS_HUB_BROWSER;
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || undefined;
}
const executablePath = resolveShowcaseBrowser();
const base = process.env.HARNESS_HUB_SHOWCASE_URL || 'http://127.0.0.1:18977';
const assets = path.join(root, 'docs', 'assets');
const profile = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'hh-showcase-browser-'));
const { chromium } = require(playwright);
const isBrowserOs = /browseros/i.test(String(executablePath || ''));
const launchArgs = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  ...(isBrowserOs ? ['--disable-browseros-server', '--disable-browseros-server-updater'] : []),
];
const launchOptions = {
  headless: true,
  args: launchArgs,
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 2,
  ...(executablePath ? { executablePath } : {}),
  ...(isBrowserOs ? { env: { ...process.env, BROWSERCLAW_DIR: path.join(profile, '.browserclaw') } } : {}),
};
const context = await chromium.launchPersistentContext(profile, launchOptions);
const now = Date.now();
let thread = { id: 'ast_showcase', title: 'Fix a flaky API retry', createdAtMs: now - 120000, updatedAtMs: now, linkedSessions: [], turns: [{
  id: 'turn_showcase', lang: 'en', status: 'completed', userPrompt: 'Fix the flaky API retry, cover the neighboring path, and verify the normal entry point.', createdAtMs: now - 120000,
  assistantReply: 'I routed this to a coding harness and checked the worker’s output against the requested outcome.',
  routing: { action: 'create_session', harness: 'codex', model: 'gpt-5-codex', difficulty: 'hard', rationale: 'Repository tools and a targeted regression are required.', quotaRationale: 'Synthetic showcase only; no provider usage is read.', outcomeCriteria: ['Fix the retry race', 'Run the targeted regression', 'Read back the normal API entry point'] },
  dispatches: [{ attempt: 1, harness: 'codex', sessionId: 'demo-welcome-en', sessionTitle: 'API retry and regression', projectName: 'sample-api', model: 'gpt-5-codex', status: 'completed', startedAtMs: now - 110000, finishedAtMs: now - 60000, progressText: 'Targeted tests and entry-point readback passed.', replyPreview: 'Fixed the retry race. The neighboring endpoint was checked. The targeted regression passed (12/12); GET /health returned 200.', acceptance: { verdict: 'passed', verifierModel: 'fixture-verifier', summary: 'All requested outcomes were verified.', repairEvidence: { change: 'Updated the retry guard', related: 'Checked the neighboring endpoint', test: '12/12 targeted tests passed', readback: 'GET /health returned 200' } } }],
}] };
const summary = { id: thread.id, title: thread.title, turnCount: 1, linkedSessionCount: 0, status: 'completed', preview: thread.turns[0].userPrompt, updatedAtMs: now };
const page = context.pages()[0];
await page.route((url) => url.pathname === '/api/events', (route) => route.fulfill({ status: 204, body: '' }));
const showcaseHost = { hostname: 'studio-hub', instanceName: 'studio-hub', platform: 'darwin', arch: 'arm64', nodeVersion: 'v24', mode: 'hub', nodeId: 'node_showcase', lanUrls: [] };
const showcasePeers = [{ nodeId: 'node_demo_worker', name: 'dev-workstation', os: 'windows', host: '192.0.2.10', port: 18788, connected: true, online: true, harnesses: ['codex', 'claude'], source: 'mdns' }];
const skills = ['repo-review', 'test-runner', 'release-checks', 'browser-automation', 'code-search', 'documentation'].map((folder) => ({ folder, name: folder, description: 'Synthetic skill: ' + folder.replaceAll('-', ' '), status: 'same', presence: { agents: { installed: true }, codex: { installed: true }, copilot: { installed: true } } }));
const fakeResources = { cpuModel: 'Demo CPU', cpuCores: 8, loadAvg: [1.2, 1.1, 1.0], memory: { usedGiB: 8, totalGiB: 24 }, swap: { usedGiB: 0, totalGiB: 4 }, diskRoot: { freeGiB: 80, usedPct: 20 } };
await page.route('**/api/skills', async (route) => route.fulfill({ json: { skills, summary: { total: 6, same: 6, diverged: 0, byHarness: { agents: 6, codex: 6, copilot: 6 } }, roots: [] } }));
await page.route((url) => url.pathname === '/api/kb', async (route) => {
  const response = await route.fetch();
  const data = await response.json();
  await route.fulfill({ response, json: { ...data, memoryDir: '~/.harness-hub/memory', currentMd: '# Showcase memory', docs: { currentMd: '# Showcase memory', indexMd: '# Index', simMd: '# Synthetic problems', skillsMd: '# Synthetic skills' }, stats: { problemDomains: [{ domain: 'engineering', count: 2 }], domains: [{ domain: 'engineering', count: 2 }], problemCount: 2, guardrailCount: 1 }, nativeMemories: [], nativeMemoriesMap: {}, nativeDetailed: {}, problems: [], guardrails: [] } });
});
await page.route('**/api/discovery', async (route) => {
  const response = await route.fetch();
  const data = await response.json();
  await route.fulfill({ response, json: { ...data, host: showcaseHost, lanPeers: showcasePeers, localHarnesses: (data.localHarnesses || []).map((h) => ({ ...h, version: h.available ? 'fixture' : '', endpoint: undefined, latencyMs: h.available ? 4 : undefined })) } });
});
await page.route('**/api/overview', async (route) => {
  const response = await route.fetch();
  const data = await response.json();
  await route.fulfill({ response, json: { ...data, host: showcaseHost, resources: fakeResources, macResources: fakeResources, models: [{ id: 'demo-balanced', harness: 'demo', displayName: 'Demo Balanced', context_window: 128000 }], cronJobs: [] } });
});
await page.route('**/api/sessions/demo/*', async (route) => {
  const response = await route.fetch();
  const data = await response.json();
  await route.fulfill({ response, json: { ...data, session: data.session ? { ...data.session, cwd: '/workspace/sample-api', projectName: 'sample-api' } : data.session } });
});
await page.route('**/api/assistant/state?*', async (route) => {
  const response = await route.fetch();
  const data = await response.json();
  await route.fulfill({ response, json: { ...data, threads: [{ ...summary, title: thread.title, preview: thread.turns[0].userPrompt }], activeThread: thread } });
});
await page.route('**/api/assistant/threads/ast_showcase', async (route) => {
  await route.fulfill({ json: { ok: true, thread } });
});
await page.route('**/api/bootstrap', async (route) => {
  const response = await route.fetch();
  const data = await response.json();
  const ws = '/workspace/sample-api';
  await route.fulfill({ response, json: { ...data, host: 'studio-hub', defaultWorkspace: ws, workspaceEntries: [{ path: ws, name: 'sample-api', kind: 'project', isDefault: true }], workspaces: [ws], discovery: { ...data.discovery, host: showcaseHost, lanPeers: showcasePeers },
    capabilities: Object.fromEntries(Object.entries(data.capabilities || {}).map(([id, cap]) => [id, { ...cap, workspaces: [{ path: ws, name: 'sample-api', kind: 'project', isDefault: true }] }])),
    overview: { ...data.overview, host: 'studio-hub', resources: fakeResources, macResources: fakeResources, models: [{ id: 'demo-balanced', harness: 'demo', displayName: 'Demo Balanced', context_window: 128000 }], gateways: Object.fromEntries(Object.entries(data.overview?.gateways || {}).map(([id, entry]) => [id, { ...entry, ...(id === 'browserosNeo' ? { url: 'http://127.0.0.1:9010' } : {}) }])) },
    sessions: (data.sessions || []).map((session) => ({ ...session, cwd: ws, projectName: 'sample-api' })) } });
});
await page.goto(base + '/#/assistant', { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.ast-turn', { timeout: 15000 });
await page.waitForTimeout(400);
await page.screenshot({ path: path.join(assets, '00-unified-assistant.png') });
await page.goto(base + '/#/session/demo/demo-welcome-en', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(450);
await page.screenshot({ path: path.join(assets, '01-workspace-chat.png') });
for (const [view, file] of [['runtime', '02-discovery-usage.png'], ['runtime', '03-lan-nodes-apps.png'], ['skills', '04-skills-models.png'], ['kb', '05-unified-memory.png']]) {
  await page.goto(base + '/#view=' + view, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(450);
  if (file.startsWith('03')) await page.locator('#lanNodesSection').scrollIntoViewIfNeeded().catch(() => {});
  if (file.startsWith('05')) await page.evaluate(() => {
    document.documentElement.setAttribute('data-theme', 'light');
    const header = document.getElementById('kbHeaderMeta');
    if (header) header.textContent = '📂 ~/.harness-hub/memory · Synthetic showcase';
    const current = document.getElementById('kbGuardrailCurrentMd');
    if (current) current.textContent = 'Showcase memory: synthetic project guidance only.';
  });
  await page.screenshot({ path: path.join(assets, file) });
}
await page.setViewportSize({ width: 820, height: 1080 });
thread = { ...thread, title: '修复接口重试与验收', turns: [{ ...thread.turns[0], userPrompt: '修复接口重试偶发失败，检查相邻路径，并从正常入口读回。', assistantReply: '已派发到具备代码与测试能力的引擎，并核对实际验收结果。', routing: { ...thread.turns[0].routing, rationale: '需要仓库工具与针对性回归测试。', quotaRationale: '演示数据；不读取真实用量。', outcomeCriteria: ['修复重试竞争', '运行针对性回归', '正常入口读回'] } }] };
await page.goto(base + '/?showcase=zh#/assistant', { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.ast-turn', { timeout: 15000 });
await page.evaluate(() => {
  const user = document.querySelector('.ast-user-text');
  const reply = document.querySelector('.ast-master-reply');
  const dispatch = document.querySelector('.ast-dispatch-title');
  const summary = document.querySelector('.ast-accept-summary');
  if (!user || !reply || !dispatch || !summary) throw new Error('Chinese showcase DOM is unavailable');
  if (user) user.textContent = '修复接口重试偶发失败，检查相邻路径，并从正常入口读回。';
  if (reply) reply.textContent = '已派发到具备代码与测试能力的引擎，并核对实际验收结果。';
  if (dispatch) dispatch.textContent = '接口重试与针对性回归';
  if (summary) summary.textContent = '已完成全部验收，针对性测试与正常入口读回通过。';
  const stream = document.getElementById('astViewport');
  if (stream) stream.scrollTop = 0;
});
await page.screenshot({ path: path.join(assets, '06-ipad-zh.png') });
await page.setViewportSize({ width: 390, height: 844 });
await page.goto(base + '/#/launchpad', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(450);
await page.screenshot({ path: path.join(assets, '07-iphone-mobile.png') });
await context.close();
fs.rmSync(profile, { recursive: true, force: true });
if (process.argv.includes('--video')) {
  const images = ['00-unified-assistant.png', '01-workspace-chat.png', '04-skills-models.png', '05-unified-memory.png'];
  const inputs = images.flatMap((name) => ['-loop', '1', '-t', '5', '-i', path.join(assets, name)]);
  const filters = images.map((_, i) => '[' + i + ':v]scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[v' + i + ']').join(';');
  const result = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', ...inputs, '-filter_complex', filters + ';[v0][v1][v2][v3]concat=n=4:v=1:a=0[v]', '-map', '[v]', '-c:v', 'libx264', '-preset', 'fast', '-crf', '22', '-movflags', '+faststart', path.join(assets, 'harness-hub-demo.mp4')], { stdio: 'inherit' });
  if (result.status !== 0) throw new Error('ffmpeg failed to render the showcase video');
  for (const args of [
    ['-i', path.join(assets, 'harness-hub-demo.mp4'), '-frames:v', '1', '-q:v', '3', path.join(assets, 'harness-hub-poster.jpg')],
    ['-i', path.join(assets, 'harness-hub-demo.mp4'), '-t', '8', '-vf', 'fps=10,scale=640:-1:flags=lanczos', '-loop', '0', path.join(assets, 'harness-hub-preview.gif')],
  ]) {
    const out = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', ...args], { stdio: 'inherit' });
    if (out.status !== 0) throw new Error('ffmpeg failed to render a showcase preview');
  }
}
