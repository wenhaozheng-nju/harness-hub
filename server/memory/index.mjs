import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  DOC_FILES,
  SIM_SCHEMA,
  buildStarterSeed,
  loadMemoryConfig,
  mergeMemoryConfig,
  normalizeDomainName,
  normalizeHarnessName,
  resolveMemoryDir,
  resolveSkillRoots,
} from "./config.mjs";
import {
  appendJsonlLine,
  atomicWriteJson,
  atomicWriteText,
  pathExistsSync,
  readJsonIfExists,
  readTextIfExists,
  scrubSecrets,
  withMemoryLock,
} from "./lock-io.mjs";
import { collectNativeMemories, collectNativeMemoriesDetailed } from "./native-probes.mjs";
import { matchesKeywords, queryMemory } from "./query.mjs";
import { runReflectionScan } from "./reflection.mjs";
import {
  renderCurrentMd,
  renderIndexMd,
  renderSimMd,
  renderSkillsMd,
  renderStarterRobustMd,
  renderStarterStaleMd,
  renderStarterTransferMd,
} from "./render.mjs";
import {
  buildAliasEvent,
  buildAttemptEvent,
  buildReverseAliases,
  buildVerifyEvent,
  computeMemoryStats,
  enrichEntry,
  makeHttpError,
  parseAttemptsJsonl,
  replayEvents,
  resolveAlias,
} from "./schema.mjs";
import {
  getSkillDetail as getSkillDetailImpl,
  linkSkill as linkSkillImpl,
  scanSkills,
} from "./skills.mjs";

export {
  DOC_FILES,
  SIM_SCHEMA,
  normalizeDomainName,
  normalizeHarnessName,
  resolveMemoryDir,
  scrubSecrets,
};

const MAX_OVERVIEW_CURRENT_MD_BYTES = 40 * 1024;

function boundUtf8Text(raw, maxBytes = MAX_OVERVIEW_CURRENT_MD_BYTES) {
  const str = String(raw || "");
  if (!str || maxBytes <= 0 || Buffer.byteLength(str, "utf8") <= maxBytes) {
    return str;
  }
  const suffix = "\n... (truncated)";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(str.slice(0, mid), "utf8") <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (lo > 0 && str.charCodeAt(lo - 1) >= 0xd800 && str.charCodeAt(lo - 1) <= 0xdbff) {
    lo -= 1;
  }
  return str.slice(0, lo) + suffix;
}

function probeLoopbackPort(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const done = (up) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(up);
    };
    sock.setTimeout(timeoutMs);
    sock.on("connect", () => done(true));
    sock.on("timeout", () => done(false));
    sock.on("error", () => done(false));
  });
}

async function collectFreshness(memoryDir, config) {
  const nowIso = new Date().toISOString();
  let diskAvailGib = null;
  try {
    const stat = await fsp.statfs(memoryDir);
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    if (Number.isFinite(freeBytes)) {
      diskAvailGib = Number((freeBytes / (1024 ** 3)).toFixed(1));
    }
  } catch {
    diskAvailGib = null;
  }

  const listeners = {};
  const ports = Array.isArray(config?.healthPorts) ? config.healthPorts : [];
  if (ports.length > 0) {
    const checks = await Promise.all(
      ports.map(async (port) => [String(port), await probeLoopbackPort(port)])
    );
    for (const [k, v] of checks) {
      listeners[k] = v;
    }
  }

  return {
    checked_at: nowIso,
    refreshedAt: nowIso,
    disk_avail_gib: diskAvailGib,
    listeners,
  };
}

function normalizeDocKey(rawName) {
  const clean = String(rawName || "").trim();
  if (!clean || clean.includes("/") || clean.includes("\\") || clean.includes("..")) {
    return "";
  }
  const key = clean.toLowerCase().replace(/\.md$/i, "");
  return Object.hasOwn(DOC_FILES, key) ? key : "";
}

export function createMemoryService(opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const workspaces = Array.isArray(opts.workspaces) ? [...opts.workspaces] : [];
  const overrideSkillRoots = Array.isArray(opts.skillRoots) ? opts.skillRoots : null;
  const demo = opts.demo === true;
  const memoryDir = resolveMemoryDir({
    memoryDir: opts.memoryDir,
    workspaces,
    cwd: opts.cwd || "",
    homeDir,
    env,
    platform,
  });
  const dataDir = path.join(memoryDir, "data");
  const stateDir = path.join(memoryDir, "state");
  const seedPath = path.join(dataDir, "problems.seed.json");
  const attemptsPath = path.join(dataDir, "attempts.jsonl");
  const memoryJsonPath = path.join(dataDir, "memory.json");
  const skillCatalogPath = path.join(dataDir, "skill-catalog.json");
  const freshnessPath = path.join(dataDir, "freshness.json");
  const configPath = path.join(memoryDir, "memory.config.json");

  let nativeCache = { at: 0, items: null, detailed: null, inFlight: null };

  async function getResolvedSkillRoots(config) {
    return resolveSkillRoots({
      homeDir,
      workspaces,
      configuredRoots: config?.skillRoots || [],
      overrideRoots: demo ? (overrideSkillRoots || []) : overrideSkillRoots,
      env,
      platform,
    });
  }

  async function materializeUnlocked(memory, catalog, freshness, config) {
    memory.skill_count = catalog.length;
    memory.diverged_skills = catalog.filter((c) => c.status === "diverged").map((c) => c.folder);
    memory.unlinked_duplicate_skills = catalog.filter((c) => c.physical_duplicate).map((c) => c.folder);
    memory.freshness = freshness;

    await atomicWriteJson(memoryJsonPath, memory);
    await atomicWriteJson(skillCatalogPath, catalog);
    await atomicWriteJson(freshnessPath, freshness);
    await atomicWriteText(path.join(memoryDir, DOC_FILES.index), renderIndexMd(memory, catalog));
    await atomicWriteText(path.join(memoryDir, DOC_FILES.sim), renderSimMd(memory, catalog));
    await atomicWriteText(path.join(memoryDir, DOC_FILES.skills), renderSkillsMd(catalog));
    await atomicWriteText(path.join(memoryDir, DOC_FILES.current), renderCurrentMd(freshness, catalog, memory, config));
  }

  async function rebuildUnlocked() {
    const config = await loadMemoryConfig(memoryDir);
    const extraSecretPatterns = Array.isArray(config.customSecretPatterns) ? config.customSecretPatterns : [];
    const seed = (await readJsonIfExists(seedPath, null)) || buildStarterSeed({ withExamples: false });
    const attemptsRaw = await readTextIfExists(attemptsPath);
    const events = parseAttemptsJsonl(attemptsRaw);
    const skillRoots = await getResolvedSkillRoots(config);
    const { catalog } = scanSkills(skillRoots, { extraSecretPatterns });
    const freshness = await collectFreshness(memoryDir, config);
    const memory = replayEvents(seed, events, { extraSecretPatterns, nowIso: freshness.checked_at });

    await materializeUnlocked(memory, catalog, freshness, config);
    nativeCache = { at: 0, items: null, detailed: null, inFlight: null };

    const revAliases = buildReverseAliases(memory.aliases);
    const enriched = memory.entries.map((e) => enrichEntry(e, revAliases.get(e.id) || []));
    const stats = computeMemoryStats(enriched, memory.aliases, catalog, memory.built_at);
    return { memory, catalog, freshness, config, stats };
  }

  async function ensureInitialized({ withExamples = false } = {}) {
    await fsp.mkdir(memoryDir, { recursive: true });
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.mkdir(stateDir, { recursive: true });

    const createdFiles = [];
    await withMemoryLock(dataDir, async () => {
      if (!pathExistsSync(configPath)) {
        await atomicWriteJson(configPath, mergeMemoryConfig(null));
        createdFiles.push("memory.config.json");
      }
      if (!pathExistsSync(seedPath)) {
        await atomicWriteJson(seedPath, buildStarterSeed({ withExamples: Boolean(withExamples) }));
        createdFiles.push("data/problems.seed.json");
      }
      if (!pathExistsSync(attemptsPath)) {
        await atomicWriteText(attemptsPath, "");
        createdFiles.push("data/attempts.jsonl");
      }
      const staticStarters = [
        [DOC_FILES.robust, renderStarterRobustMd],
        [DOC_FILES.transfer, renderStarterTransferMd],
        [DOC_FILES.stale, renderStarterStaleMd],
      ];
      for (const [filename, renderer] of staticStarters) {
        const full = path.join(memoryDir, filename);
        if (!pathExistsSync(full)) {
          await atomicWriteText(full, renderer());
          createdFiles.push(filename);
        }
      }

      const generatedFiles = [
        "data/memory.json",
        "data/skill-catalog.json",
        "data/freshness.json",
        DOC_FILES.current,
        DOC_FILES.index,
        DOC_FILES.sim,
        DOC_FILES.skills,
      ];
      const missingGenerated = generatedFiles.filter((rel) => !pathExistsSync(path.join(memoryDir, rel)));
      if (createdFiles.length > 0 || missingGenerated.length > 0) {
        await rebuildUnlocked();
        for (const rel of missingGenerated) {
          if (!createdFiles.includes(rel)) createdFiles.push(rel);
        }
      }
    });

    return {
      memoryDir,
      initialized: true,
      alreadyInitialized: createdFiles.length === 0,
      createdFiles,
    };
  }

  async function readReflectionStateDirect(extraSecretPatterns = []) {
    const statePath = path.join(stateDir, "reflection-state.json");
    const reportsDir = path.join(stateDir, "reports");
    const state = (await readJsonIfExists(statePath, {})) || {};
    let latestReportName = "";
    let latestReportMd = "";
    try {
      if (fs.existsSync(reportsDir)) {
        const reports = (await fsp.readdir(reportsDir)).filter((f) => f.endsWith(".md")).sort().reverse();
        if (reports.length > 0) {
          latestReportName = reports[0];
          const raw = await readTextIfExists(path.join(reportsDir, reports[0]), 16 * 1024);
          const scrubbed = scrubSecrets(raw, extraSecretPatterns);
          latestReportMd = scrubbed.length > 4000 ? scrubbed.slice(0, 4000) + "\n... (truncated)" : scrubbed;
        }
      }
    } catch {
      // Ignore unreadable reports directory
    }
    return {
      lastRunAt: String(state.last_run_at || ""),
      lastWatermarkMs: Number(state.last_watermark_ms || 0),
      latestReportName,
      latestReportMd,
    };
  }

  async function getNativeBundleCached({ force = false, config = null } = {}) {
    if (demo) return { items: [], detailed: null };
    const now = Date.now();
    if (!force && nativeCache.items && nativeCache.detailed && now - nativeCache.at < 15_000) {
      return { items: nativeCache.items, detailed: nativeCache.detailed };
    }
    if (nativeCache.inFlight) return nativeCache.inFlight;
    const cfg = config || (await loadMemoryConfig(memoryDir));
    const probeOpts = {
      memoryDir,
      homeDir,
      workspaces,
      platform,
      env,
      extraSecretPatterns: cfg.customSecretPatterns || [],
    };
    nativeCache.inFlight = Promise.all([
      collectNativeMemories(probeOpts),
      collectNativeMemoriesDetailed(probeOpts),
    ])
      .then(([items, detailed]) => {
        nativeCache = { at: Date.now(), items, detailed, inFlight: null };
        return { items, detailed };
      })
      .catch(() => {
        nativeCache.inFlight = null;
        return { items: [], detailed: null };
      });
    return nativeCache.inFlight;
  }

  async function rebuild() {
    await ensureInitialized();
    const res = await withMemoryLock(dataDir, () => rebuildUnlocked());
    return {
      ok: true,
      refreshedAt: res.freshness.checked_at,
      stats: res.stats,
    };
  }

  async function getOverview(overviewOpts = {}) {
    await ensureInitialized();
    const [config, mem, catalog, freshness, currentMdRaw, indexMd, simMd, robustMd, transferMd, staleMd, skillsMd] =
      await Promise.all([
        loadMemoryConfig(memoryDir),
        readJsonIfExists(memoryJsonPath, { entries: [], aliases: {} }),
        readJsonIfExists(skillCatalogPath, []),
        readJsonIfExists(freshnessPath, {}),
        readTextIfExists(path.join(memoryDir, DOC_FILES.current)),
        readTextIfExists(path.join(memoryDir, DOC_FILES.index)),
        readTextIfExists(path.join(memoryDir, DOC_FILES.sim)),
        readTextIfExists(path.join(memoryDir, DOC_FILES.robust)),
        readTextIfExists(path.join(memoryDir, DOC_FILES.transfer)),
        readTextIfExists(path.join(memoryDir, DOC_FILES.stale)),
        readTextIfExists(path.join(memoryDir, DOC_FILES.skills)),
      ]);

    const queried = queryMemory(mem || { entries: [], aliases: {} }, overviewOpts, catalog || []);
    const includeNative =
      overviewOpts.includeNative !== false &&
      overviewOpts.includeNative !== "0" &&
      overviewOpts.includeNative !== "false";
    const nativeBundle = includeNative
      ? await getNativeBundleCached({ config })
      : { items: [], detailed: null };
    const nativeMemories = nativeBundle.items || [];
    const nativeDetailed = nativeBundle.detailed || null;
    const rawReflection =
      nativeDetailed?.reflection || (await readReflectionStateDirect(config?.customSecretPatterns || []));
    const reflectionState = {
      lastRunAt: String(rawReflection?.lastRunAt || ""),
      lastWatermarkMs: Number(rawReflection?.lastWatermarkMs || 0),
      latestReportName: String(rawReflection?.latestReportName || ""),
      latestReportMd: String(rawReflection?.latestReportMd || ""),
    };
    const currentMd = boundUtf8Text(currentMdRaw, MAX_OVERVIEW_CURRENT_MD_BYTES);
    const guardrails = queried.results.filter((e) => e.entry_kind === "guardrail");

    return {
      memoryDir,
      currentMd,
      docs: {
        "CURRENT.md": currentMd,
        "INDEX.md": indexMd,
        "SIM.md": simMd,
        "ROBUST.md": robustMd,
        "TRANSFER.md": transferMd,
        "STALE.md": staleMd,
        "SKILLS.md": skillsMd,
      },
      stats: queried.stats,
      entries: queried.results,
      guardrails,
      aliases: mem?.aliases || {},
      freshness: {
        ...(freshness || {}),
        refreshedAt: freshness?.refreshedAt || freshness?.checked_at || mem?.built_at || "",
      },
      builtAt: mem?.built_at || "",
      divergedSkills: mem?.diverged_skills || [],
      unlinkedDuplicateSkills: mem?.unlinked_duplicate_skills || [],
      nativeMemories,
      nativeDetailed,
      reflectionState,
      config,
    };
  }

  async function getDoc(rawName, { offset = 0, limit = 0 } = {}) {
    await ensureInitialized();
    const key = normalizeDocKey(rawName);
    if (!key) {
      throw makeHttpError(
        "Unsupported memory document name. Allowed: " + Object.values(DOC_FILES).join(", "),
        400
      );
    }
    const file = DOC_FILES[key];
    const fullPath = path.join(memoryDir, file);
    if (!fs.existsSync(fullPath)) {
      throw makeHttpError("Memory document not found: " + file, 404);
    }
    const raw = await fsp.readFile(fullPath, "utf8");
    const lines = raw.split(/\r?\n/);
    const totalLines = lines.length;
    const startIdx = Math.max(0, Number.isFinite(Number(offset)) ? Math.floor(Number(offset)) : 0);
    const reqLimit = Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 0;
    let slice = lines;
    let truncated = false;
    if (startIdx > 0 || reqLimit > 0) {
      const capped = reqLimit > 0 ? Math.min(2000, reqLimit) : 2000;
      slice = lines.slice(startIdx, startIdx + capped);
      truncated = startIdx + slice.length < totalLines;
    }
    return {
      name: file,
      key,
      file,
      totalLines,
      startLine: startIdx + 1,
      returnedLines: slice.length,
      truncated,
      content: slice.join("\n"),
    };
  }

  async function queryEntries(queryOpts = {}) {
    await ensureInitialized();
    const [config, mem, catalog] = await Promise.all([
      loadMemoryConfig(memoryDir),
      readJsonIfExists(memoryJsonPath, { entries: [], aliases: {} }),
      readJsonIfExists(skillCatalogPath, []),
    ]);

    const normalizedOpts = {
      ...queryOpts,
      stateFilter: queryOpts.stateFilter ?? queryOpts.state ?? "",
      catalog:
        queryOpts.catalog === true ||
        queryOpts.catalog === "1" ||
        queryOpts.catalog === "true",
    };

    const base = queryMemory(mem || { entries: [], aliases: {} }, normalizedOpts, catalog || []);
    const allResults = Array.isArray(base.results) ? base.results : [];
    const offsetRaw = Number(queryOpts.offset);
    const limitRaw = Number(queryOpts.limit);
    const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0;
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 0;

    let results = allResults;
    let truncated = false;
    if (offset > 0 || limit > 0) {
      results = limit > 0 ? allResults.slice(offset, offset + limit) : allResults.slice(offset);
      truncated = offset + results.length < allResults.length;
    }

    const out = {
      ...base,
      results,
      total: allResults.length,
      ...(offset > 0 || limit > 0 ? { offset, limit, truncated } : {}),
    };

    const wantNative =
      queryOpts.includeNative === true ||
      queryOpts.includeNative === "1" ||
      queryOpts.includeNative === "true";
    if (wantNative) {
      const nativeBundle = await getNativeBundleCached({ config });
      const searchQ = String(queryOpts.q ?? queryOpts.problem ?? queryOpts.search ?? "").trim();
      out.nativeMemories = searchQ
        ? (nativeBundle.items || []).filter((item) => {
            const blob = [item.label, item.name, item.harness, item.path, item.preview, item.content]
              .filter(Boolean)
              .join(" ");
            return matchesKeywords(blob, searchQ);
          })
        : (nativeBundle.items || []);
      out.nativeDetailed = nativeBundle.detailed;
    }

    return out;
  }

  async function appendAttempt(payload) {
    await ensureInitialized();
    return withMemoryLock(dataDir, async () => {
      const config = await loadMemoryConfig(memoryDir);
      const extraSecretPatterns = Array.isArray(config.customSecretPatterns) ? config.customSecretPatterns : [];
      const { row, entryId, attemptId } = buildAttemptEvent(payload, extraSecretPatterns);
      const seed = (await readJsonIfExists(seedPath, null)) || buildStarterSeed({ withExamples: false });
      const existingEvents = parseAttemptsJsonl(await readTextIfExists(attemptsPath));
      const freshness = await collectFreshness(memoryDir, config);

      // Validate replay in memory BEFORE mutating attempts.jsonl
      const nextMemory = replayEvents(seed, [...existingEvents, row], {
        extraSecretPatterns,
        nowIso: freshness.checked_at,
      });
      const skillRoots = await getResolvedSkillRoots(config);
      const { catalog } = scanSkills(skillRoots, { extraSecretPatterns });

      await appendJsonlLine(attemptsPath, row);
      await materializeUnlocked(nextMemory, catalog, freshness, config);
      nativeCache = { at: 0, items: null, detailed: null, inFlight: null };

      const canonicalEntryId = resolveAlias(entryId, nextMemory.aliases);
      return {
        ok: true,
        entryId: canonicalEntryId,
        attemptId,
        builtAt: nextMemory.built_at,
      };
    });
  }

  async function verifyAttempt(rawAttemptId, payload = {}) {
    await ensureInitialized();
    return withMemoryLock(dataDir, async () => {
      const config = await loadMemoryConfig(memoryDir);
      const extraSecretPatterns = Array.isArray(config.customSecretPatterns) ? config.customSecretPatterns : [];
      const { row, attemptId } = buildVerifyEvent(rawAttemptId, payload, extraSecretPatterns);
      const seed = (await readJsonIfExists(seedPath, null)) || buildStarterSeed({ withExamples: false });
      const existingEvents = parseAttemptsJsonl(await readTextIfExists(attemptsPath));
      const freshness = await collectFreshness(memoryDir, config);

      // Validate replay in memory BEFORE mutating attempts.jsonl
      const nextMemory = replayEvents(seed, [...existingEvents, row], {
        extraSecretPatterns,
        nowIso: freshness.checked_at,
      });
      const skillRoots = await getResolvedSkillRoots(config);
      const { catalog } = scanSkills(skillRoots, { extraSecretPatterns });

      await appendJsonlLine(attemptsPath, row);
      await materializeUnlocked(nextMemory, catalog, freshness, config);
      nativeCache = { at: 0, items: null, detailed: null, inFlight: null };

      let entryId = "";
      for (const e of nextMemory.entries) {
        if ((e.attempts || []).some((a) => a.id === attemptId)) {
          entryId = e.id;
          break;
        }
      }
      return {
        ok: true,
        attemptId,
        entryId,
        builtAt: nextMemory.built_at,
      };
    });
  }

  async function addAlias(rawFromId, rawToId, extraOpts = {}) {
    await ensureInitialized();
    return withMemoryLock(dataDir, async () => {
      const config = await loadMemoryConfig(memoryDir);
      const extraSecretPatterns = Array.isArray(config.customSecretPatterns) ? config.customSecretPatterns : [];
      const { row, fromId, toId } = buildAliasEvent(rawFromId, rawToId, extraOpts, extraSecretPatterns);
      const seed = (await readJsonIfExists(seedPath, null)) || buildStarterSeed({ withExamples: false });
      const existingEvents = parseAttemptsJsonl(await readTextIfExists(attemptsPath));
      const freshness = await collectFreshness(memoryDir, config);

      const nextMemory = replayEvents(seed, [...existingEvents, row], {
        extraSecretPatterns,
        nowIso: freshness.checked_at,
      });
      const skillRoots = await getResolvedSkillRoots(config);
      const { catalog } = scanSkills(skillRoots, { extraSecretPatterns });

      await appendJsonlLine(attemptsPath, row);
      await materializeUnlocked(nextMemory, catalog, freshness, config);
      nativeCache = { at: 0, items: null, detailed: null, inFlight: null };

      return {
        ok: true,
        fromId,
        toId: resolveAlias(toId, nextMemory.aliases),
        builtAt: nextMemory.built_at,
      };
    });
  }

  async function runReflection({ hours = 24, dryRun = false } = {}) {
    await ensureInitialized();
    const config = await loadMemoryConfig(memoryDir);
    const skillRoots = await getResolvedSkillRoots(config);
    const isDryRun = dryRun === true || dryRun === "1" || dryRun === "true";
    const report = await runReflectionScan({
      memoryDir,
      homeDir,
      workspaces,
      skillRoots,
      config,
      hours,
      dryRun: isDryRun,
    });
    if (!isDryRun) {
      nativeCache = { at: 0, items: null, detailed: null, inFlight: null };
    }
    return { ok: true, dryRun: isDryRun, report };
  }

  async function getSkillsMatrix() {
    const config = await loadMemoryConfig(memoryDir);
    const skillRoots = await getResolvedSkillRoots(config);
    const { skills, summary, roots } = scanSkills(skillRoots, {
      extraSecretPatterns: config.customSecretPatterns || [],
    });
    return { skills, summary, roots };
  }

  async function getSkillDetail(folder) {
    const config = await loadMemoryConfig(memoryDir);
    const skillRoots = await getResolvedSkillRoots(config);
    return getSkillDetailImpl(folder, skillRoots, {
      extraSecretPatterns: config.customSecretPatterns || [],
    });
  }

  async function linkSkill({ folder, targetRoot, confirm = false } = {}) {
    const config = await loadMemoryConfig(memoryDir);
    const skillRoots = await getResolvedSkillRoots(config);
    const res = linkSkillImpl({ folder, targetRoot, confirm, skillRoots });
    if (res.ok && !res.alreadyLinked && pathExistsSync(memoryJsonPath)) {
      await rebuild().catch(() => {});
    }
    return res;
  }

  async function getNativeMemories({ detailed = false } = {}) {
    const config = await loadMemoryConfig(memoryDir);
    const bundle = await getNativeBundleCached({ force: true, config });
    return detailed ? bundle.detailed : bundle.items;
  }

  return {
    memoryDir,
    ensureInitialized,
    getOverview,
    getDoc,
    query: queryEntries,
    queryEntries,
    appendAttempt,
    verifyAttempt,
    addAlias,
    rebuild,
    runReflection,
    getSkillsMatrix,
    getSkillDetail,
    linkSkill,
    getNativeMemories,
  };
}
