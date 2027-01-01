import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const IS_WIN = process.platform === "win32";

const VIRTUAL_IFACE_NAME_RE =
  /(?:^docker|^br-|^veth|vethernet|\bwsl\b|hyper-v|default switch|^utun|^tun\d*|^tap\d*|wintun|tap-windows|npcap|vmnet|vmware|vbox|virtualbox|host-only|tailscale|zerotier|wireguard|^wg\d*|radmin|hamachi|clash|mihomo|sing-box|^meta\b|loopback|^lo\d*)/i;

const ACL_RESTRICTED_PATHS = new Set();

export function stripWinVerbatimPrefix(rawPath) {
  if (typeof rawPath !== "string") return "";
  return rawPath
    .replace(/^\\\\\?\\UNC\\/i, "\\\\")
    .replace(/^\\\\\?\\([A-Za-z]:[\\/])/, "$1")
    .replace(/^\/\/\?\/([A-Za-z]:\/)/, "$1");
}

export function expandWinEnvVars(raw, env = process.env) {
  if (typeof raw !== "string" || !raw.includes("%")) return raw;
  let upperLookup = null;
  return raw.replace(/%([A-Za-z_][A-Za-z0-9_()]*)%/g, (full, name) => {
    if (env && Object.prototype.hasOwnProperty.call(env, name) && env[name] != null) {
      return String(env[name]);
    }
    if (!upperLookup) {
      upperLookup = new Map();
      for (const [k, v] of Object.entries(env || {})) {
        if (v != null) upperLookup.set(k.toUpperCase(), String(v));
      }
    }
    const hit = upperLookup.get(name.toUpperCase());
    return hit !== undefined ? hit : full;
  });
}

export function expandUserPath(
  rawPath,
  { homeDir = os.homedir(), env = process.env, platform = process.platform } = {}
) {
  if (typeof rawPath !== "string") return "";
  let s = stripWinVerbatimPrefix(rawPath.trim());
  if (!s) return "";
  if (platform === "win32") {
    s = expandWinEnvVars(s, env);
  }
  if (s === "~") return homeDir;
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    const subParts = s.slice(2).split(/[\\/]+/).filter(Boolean);
    return subParts.length > 0 ? path.join(homeDir, ...subParts) : homeDir;
  }
  if (platform === "win32" && process.platform !== "win32" && s.startsWith("/")) {
    return s.replace(/\\/g, "/");
  }
  if (platform === "win32") {
    const msysDrive = s.match(/^\/([a-zA-Z])(?:\/(.*))?$/);
    if (msysDrive) {
      const driveRoot = `${msysDrive[1].toUpperCase()}:\\`;
      const literalOnCurrentDrive = path.win32.resolve(`\\${msysDrive[1]}`);
      if (fs.existsSync(driveRoot) && !fs.existsSync(literalOnCurrentDrive)) {
        return msysDrive[2] ? path.win32.join(driveRoot, msysDrive[2]) : driveRoot;
      }
    }
    if ((s === "/tmp" || s.startsWith("/tmp/")) && !fs.existsSync(path.win32.resolve("\\tmp"))) {
      const rel = s.slice(4).replace(/^\/+/, "");
      return rel ? path.join(os.tmpdir(), rel) : os.tmpdir();
    }
  }
  return s;
}

export function normalizePathKey(rawPath, platform = process.platform) {
  if (typeof rawPath !== "string") return "";
  let s = stripWinVerbatimPrefix(rawPath.trim());
  if (!s) return "";
  s = s.replace(/\\/g, "/");
  if (/^[A-Za-z]:$/.test(s)) {
    s += "/";
  }
  const isUnc = s.startsWith("//");
  if (isUnc) {
    s = "//" + s.slice(2).replace(/\/{2,}/g, "/");
  } else {
    s = s.replace(/\/{2,}/g, "/");
  }
  if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s) && s !== "//") {
    s = s.replace(/\/+$/, "");
  }
  return platform === "win32" ? s.toLowerCase() : s;
}

export function samePath(a, b, platform = process.platform) {
  if (!a || !b) return false;
  return normalizePathKey(String(a), platform) === normalizePathKey(String(b), platform);
}

export function canonicalizeExistingPath(targetPath) {
  const cleaned = stripWinVerbatimPrefix(String(targetPath || "").trim());
  if (!cleaned) return "";
  const resolved = path.resolve(cleaned);
  try {
    const real = typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(resolved)
      : fs.realpathSync(resolved);
    return stripWinVerbatimPrefix(real);
  } catch {
    return resolved;
  }
}

export function isDirectModuleRun(importMetaUrl, argv1 = process.argv[1]) {
  if (!importMetaUrl || !argv1) return false;
  try {
    const selfPath = canonicalizeExistingPath(fileURLToPath(importMetaUrl));
    const entryPath = canonicalizeExistingPath(path.resolve(argv1));
    return samePath(selfPath, entryPath);
  } catch {
    return false;
  }
}

export function splitPathList(rawValue, platform = process.platform) {
  const s = String(rawValue || "").trim();
  if (!s) return [];
  const sepRe = platform === "win32" ? /[,;]+/ : /,/g;
  return s
    .split(sepRe)
    .map((part) => part.trim())
    .filter(Boolean);
}

export function normalizeOllamaBaseUrl(rawUrl) {
  const rawInput = String(rawUrl || "").trim();
  if (!rawInput) return "";
  const hasScheme = /^https?:\/\//i.test(rawInput);
  let normalized = rawInput;
  if (!hasScheme) {
    if (normalized.startsWith(":")) {
      normalized = `127.0.0.1${normalized}`;
    } else if (normalized === "::" || normalized === "[::]") {
      normalized = "127.0.0.1:11434";
    }
  }
  const withScheme = hasScheme ? normalized : `http://${normalized}`;
  const parsed = new URL(withScheme);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Invalid OLLAMA_HOST protocol");
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === "0.0.0.0" ||
    host === "::" ||
    host === "[::]" ||
    host === "0:0:0:0:0:0:0:0"
  ) {
    parsed.hostname = "127.0.0.1";
  }
  if (!parsed.port && !hasScheme) {
    parsed.port = "11434";
  }
  return parsed.toString().replace(/\/+$/, "");
}

function parseIpv4Octets(address) {
  const parts = String(address || "").split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((n) => (/^\d{1,3}$/.test(n) ? Number(n) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return nums;
}

export function isVirtualNetworkInterface(ifaceName, address = "") {
  if (VIRTUAL_IFACE_NAME_RE.test(String(ifaceName || ""))) {
    return true;
  }
  const octets = parseIpv4Octets(address);
  if (!octets) return false;
  const [a, b, c] = octets;
  // RFC 6598 CGNAT / overlay mesh range (100.64.0.0/10)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // VirtualBox default host-only /24 subnet (octets 192, 168, 56)
  if (a === 192 && b === 168 && c === 56) return true;
  return false;
}

function scoreLanIpv4(address) {
  const octets = parseIpv4Octets(address);
  if (!octets) return 9;
  const [first, second] = octets;
  if (first === 192 && second === 168) return 0;
  if (first === 10) return 1;
  if (first === 172 && second >= 16 && second <= 31) return 2;
  return 3;
}

export function listRankedLanIpv4Addresses(ifaces = os.networkInterfaces()) {
  const preferred = [];
  const fallback = [];
  for (const [ifaceName, addrs] of Object.entries(ifaces || {})) {
    if (!Array.isArray(addrs)) continue;
    for (const entry of addrs) {
      if (!entry || entry.family !== "IPv4" || entry.internal || !entry.address) continue;
      const ip = entry.address;
      const octets = parseIpv4Octets(ip);
      if (!octets) continue;
      // Skip RFC 3927 link-local (169.254/16) and RFC 2544 benchmark/TUN fake-IP (198.18/15)
      if (octets[0] === 169 && octets[1] === 254) continue;
      if (octets[0] === 198 && (octets[1] === 18 || octets[1] === 19)) continue;
      if (isVirtualNetworkInterface(ifaceName, ip)) {
        fallback.push(ip);
      } else {
        preferred.push(ip);
      }
    }
  }
  preferred.sort((a, b) => scoreLanIpv4(a) - scoreLanIpv4(b));
  fallback.sort((a, b) => scoreLanIpv4(a) - scoreLanIpv4(b));
  return Array.from(new Set([...preferred, ...fallback]));
}

export function getPlatformExtraBinDirs(
  homeDir = os.homedir(),
  extraDirs = [],
  env = process.env,
  platform = process.platform
) {
  const out = [...extraDirs, path.join(homeDir, ".local", "bin")];
  if (platform === "win32") {
    const isDefaultHome = samePath(homeDir, os.homedir(), "win32");
    const appData = (isDefaultHome && env?.APPDATA) || path.join(homeDir, "AppData", "Roaming");
    const localAppData =
      (isDefaultHome && env?.LOCALAPPDATA) || path.join(homeDir, "AppData", "Local");
    out.push(
      path.join(appData, "npm"),
      path.join(localAppData, "pnpm"),
      path.join(localAppData, "Microsoft", "WinGet", "Links"),
      path.join(homeDir, "scoop", "shims"),
      path.join(homeDir, ".claude", "bin"),
      path.join(localAppData, "Programs", "claude"),
      path.join(localAppData, "Programs", "Ollama")
    );
  }
  return out;
}

export function restrictWindowsPathAcl(targetPath) {
  if (!IS_WIN || !targetPath) return;
  const resolved = path.resolve(targetPath);
  const key = resolved.toLowerCase();
  if (ACL_RESTRICTED_PATHS.has(key)) return;
  ACL_RESTRICTED_PATHS.add(key);
  try {
    const username = os.userInfo().username;
    if (!username) return;
    const isDir = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory();
    const permSuffix = isDir ? ":(OI)(CI)F" : ":F";
    execFileSync(
      "icacls",
      [
        resolved,
        "/inheritance:r",
        "/grant:r",
        `${username}${permSuffix}`,
        `*S-1-5-18${permSuffix}`,
        `*S-1-5-32-544${permSuffix}`,
      ],
      { stdio: "ignore", windowsHide: true, timeout: 2500 }
    );
  } catch {
    // Best-effort ACL tightening on Windows NTFS volumes.
  }
}

function isRetryableRenameError(err) {
  const code = err?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

function makeTempPath(resolved) {
  const rand = crypto.randomBytes(6).toString("hex");
  return `${resolved}.${process.pid}.${Date.now()}.${rand}.tmp`;
}

export function writeFileAtomicSync(
  filePath,
  content,
  { mode = 0o600, dirMode = 0o700, restrictAcl = false } = {}
) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: dirMode });
  const tmp = makeTempPath(resolved);
  try {
    fs.writeFileSync(tmp, content, { mode });
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        fs.renameSync(tmp, resolved);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (!IS_WIN || !isRetryableRenameError(err)) {
          throw err;
        }
      }
    }
    if (lastErr) {
      fs.copyFileSync(tmp, resolved);
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup error
      }
    }
    if (restrictAcl && IS_WIN) {
      restrictWindowsPathAcl(resolved);
    }
    return resolved;
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function writeFileAtomic(
  filePath,
  content,
  { mode = 0o600, dirMode = 0o700, restrictAcl = false } = {}
) {
  const resolved = path.resolve(filePath);
  await fsp.mkdir(path.dirname(resolved), { recursive: true, mode: dirMode });
  const tmp = makeTempPath(resolved);
  try {
    await fsp.writeFile(tmp, content, { mode });
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await fsp.rename(tmp, resolved);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (isRetryableRenameError(err) && attempt < 4) {
          await sleep(15 * (attempt + 1));
          continue;
        }
        if (!IS_WIN || !isRetryableRenameError(err)) {
          throw err;
        }
      }
    }
    if (lastErr) {
      await fsp.copyFile(tmp, resolved);
      await fsp.unlink(tmp).catch(() => {});
    }
    if (restrictAcl && IS_WIN) {
      restrictWindowsPathAcl(resolved);
    }
    return resolved;
  } catch (err) {
    await fsp.unlink(tmp).catch(() => {});
    throw err;
  }
}

export function unwrapNpmCmdShim(cmdPath) {
  try {
    const stat = fs.statSync(cmdPath);
    if (!stat.isFile() || stat.size > 16384) return null;
    const raw = fs.readFileSync(cmdPath, "utf8");
    const shimDir = path.dirname(cmdPath);
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line || /^rem\b/i.test(line)) continue;
      const match = line.match(
        /(?:"%(?:_prog%|~dp0[\\/]?node\.exe|dp0%[\\/]?node\.exe)"|\bnode(?:\.exe)?)\s+((?:(?:"--[^"\r\n]+"|--[A-Za-z0-9_=-]+)\s+)*)"%(?:~dp0|dp0%)[\\/]([^"\r\n]+?\.(?:mjs|cjs|js))"\s+%\*/i
      );
      if (!match) continue;
      const rawFlags = (match[1] || "").trim();
      const relScript = match[2].replace(/[\\/]+/g, path.sep);
      const scriptPath = path.resolve(shimDir, relScript);
      if (!fs.existsSync(scriptPath)) continue;
      const nodeFlags = rawFlags
        ? rawFlags
            .match(/(?:"--[^"]+"|--[A-Za-z0-9_=-]+)/g)
            ?.map((f) => f.replace(/^"+|"+$/g, "")) || []
        : [];
      const bundledNode = path.join(shimDir, "node.exe");
      const nodeBin = fs.existsSync(bundledNode) ? bundledNode : process.execPath;
      return {
        command: nodeBin,
        prefixArgs: [...nodeFlags, scriptPath],
      };
    }
  } catch {
    // Fall back to cmd.exe wrapper
  }
  return null;
}

function readShebangLine(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(256);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead < 2 || buf[0] !== 0x23 || buf[1] !== 0x21) return "";
    const text = buf.subarray(0, bytesRead).toString("utf8");
    return text.split(/\r?\n/, 1)[0] || "";
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function findPosixShellOnWin(env = process.env) {
  const pathEnv = env?.PATH || env?.Path || "";
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, "");
    if (!dir) continue;
    const shCand = path.join(dir, "sh.exe");
    if (fs.existsSync(shCand)) return shCand;
  }
  const programFiles = env?.ProgramFiles || "C:\\Program Files";
  for (const rel of ["Git\\bin\\sh.exe", "Git\\usr\\bin\\sh.exe"]) {
    const cand = path.join(programFiles, rel);
    if (fs.existsSync(cand)) return cand;
  }
  return null;
}

export function quoteCmdArg(arg) {
  const clean = String(arg ?? "").replace(/\r?\n/g, " ");
  if (clean.length > 0 && /^[A-Za-z0-9_./:\\=-]+$/.test(clean) && !clean.endsWith("\\")) {
    return clean;
  }
  // Substitute % via single-pass %__HH_PCT__% env var so cmd.exe never expands
  // %VAR% tokens. Double backslashes immediately before quotes and at the end
  // of the string so CommandLineToArgvW never treats the closing quote as escaped,
  // and double internal quotes so cmd.exe quote parity stays balanced.
  const escaped = clean
    .replace(/%/g, "%__HH_PCT__%")
    .replace(/(\\*)"/g, '$1$1""')
    .replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

export function buildCmdCommandLine(binPath, args = []) {
  const parts = [`"${String(binPath).replace(/"/g, "")}"`, ...args.map(quoteCmdArg)];
  return `"${parts.join(" ")}"`;
}

export function resolveCliLaunch(
  binPath,
  args = [],
  { platform = process.platform, env = process.env } = {}
) {
  let target = String(binPath || "").trim();
  const argList = Array.isArray(args) ? args.map((a) => String(a)) : [];

  if (/\.(?:mjs|cjs|js)$/i.test(target)) {
    return {
      command: process.execPath,
      args: [target, ...argList],
      windowsVerbatimArguments: false,
    };
  }

  if (platform !== "win32") {
    return {
      command: target,
      args: argList,
      windowsVerbatimArguments: false,
    };
  }

  if (!/\.(?:exe|com|cmd|bat|ps1|mjs|cjs|js)$/i.test(target)) {
    if (fs.existsSync(`${target}.exe`)) {
      target = `${target}.exe`;
    } else if (fs.existsSync(`${target}.cmd`)) {
      target = `${target}.cmd`;
    } else if (fs.existsSync(`${target}.bat`)) {
      target = `${target}.bat`;
    } else if (fs.existsSync(target)) {
      const shebang = readShebangLine(target);
      if (/\bnode(?:\.exe)?\b/i.test(shebang)) {
        return {
          command: process.execPath,
          args: [target, ...argList],
          windowsVerbatimArguments: false,
        };
      }
      if (/\b(?:sh|bash)\b/i.test(shebang)) {
        const shBin = findPosixShellOnWin(env);
        if (shBin) {
          return {
            command: shBin,
            args: [target, ...argList],
            windowsVerbatimArguments: false,
          };
        }
      }
    }
  }

  if (/\.(?:cmd|bat)$/i.test(target)) {
    const unwrapped = unwrapNpmCmdShim(target);
    if (unwrapped) {
      return {
        command: unwrapped.command,
        args: [...unwrapped.prefixArgs, ...argList],
        windowsVerbatimArguments: false,
      };
    }
    const comspec = env?.ComSpec || env?.COMSPEC || "cmd.exe";
    return {
      command: comspec,
      args: ["/d", "/s", "/c", buildCmdCommandLine(target, argList)],
      windowsVerbatimArguments: true,
      extraEnv: { __HH_PCT__: "%" },
    };
  }

  if (/\.ps1$/i.test(target)) {
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-File", target, ...argList],
      windowsVerbatimArguments: false,
    };
  }

  return {
    command: target,
    args: argList,
    windowsVerbatimArguments: false,
  };
}

export function spawnCli(binPath, args = [], options = {}) {
  const baseEnv = options.env || process.env;
  const launch = resolveCliLaunch(binPath, args, {
    platform: options.platform || process.platform,
    env: baseEnv,
  });
  const spawnOpts = {
    windowsHide: true,
    ...options,
    ...(launch.extraEnv ? { env: { ...baseEnv, ...launch.extraEnv } } : {}),
    ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  };
  delete spawnOpts.platform;
  return spawn(launch.command, launch.args, spawnOpts);
}

export async function execCliFile(binPath, args = [], options = {}) {
  const baseEnv = options.env || process.env;
  const launch = resolveCliLaunch(binPath, args, {
    platform: options.platform || process.platform,
    env: baseEnv,
  });
  const execOpts = {
    windowsHide: true,
    ...options,
    ...(launch.extraEnv ? { env: { ...baseEnv, ...launch.extraEnv } } : {}),
    ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  };
  delete execOpts.platform;
  return execFileAsync(launch.command, launch.args, execOpts);
}

export function terminateChildProcessTree(child) {
  if (!child) return;
  if (IS_WIN && Number.isInteger(child.pid) && child.pid > 0) {
    const pid = child.pid;
    const drainStreams = () => {
      setTimeout(() => {
        try {
          child.stdout?.destroy();
        } catch {}
        try {
          child.stderr?.destroy();
        } catch {}
      }, 250).unref?.();
    };
    child.once("exit", drainStreams);
    execFile(
      "taskkill",
      ["/PID", String(pid), "/T", "/F"],
      { windowsHide: true, timeout: 4000 },
      (err) => {
        if (err) {
          try {
            child.kill();
          } catch {}
        }
        drainStreams();
      }
    );
    return;
  }
  if (!IS_WIN && Number.isInteger(child.pid) && child.pid > 0) {
    try {
      process.kill(-child.pid, "SIGTERM");
      return;
    } catch {
      // Fall back to direct child signaling when not a process group leader.
    }
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // ignore
  }
}
