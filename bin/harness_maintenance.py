#!/usr/bin/env python3
"""Routine inspection, idle-gated upgrades, quarantine, and rollback for harnesses."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime
import fcntl
import getpass
import glob
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import plistlib
import re
import select
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
import xml.etree.ElementTree as ET


ID = re.compile(r"[a-z0-9][a-z0-9-]*\Z")
VERSION = re.compile(r"(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-([\w-]+(?:\.[\w-]+)*))?")
PACKAGES = {
    "@openai/codex": "codex",
    "@github/copilot": "copilot",
    "@anthropic-ai/claude-code": "claude",
    "@google/gemini-cli": "gemini",
}
DONE = {
    "completed", "error", "cancelled", "canceled", "interrupted", "stopped",
    "failed", "done", "partial", "needs_escalation", "direct_replied",
}
HTTP_LIMIT = 16 * 1024 * 1024
SPARKLE_NS = "{http://www.andymatuschak.org/xml-namespaces/sparkle}"
QUARANTINE_TTL_SECONDS = 24 * 3600
_TAILSCALE_NET = ipaddress.ip_network("100.64.0.0/10")
_DETERMINISTIC_QUARANTINE_RE = re.compile(
    r"(?:checksum|sha[- ]?(?:256|512)|signature|publisher|patch|anchor|unsupported|invalid|mismatch|unsafe)",
    re.I,
)


def _is_local_host(host):
    if not host:
        return False
    if host == "localhost":
        return True
    try:
        addr = ipaddress.ip_address(host)
        return addr.is_private or addr.is_loopback or (addr.version == 4 and addr in _TAILSCALE_NET)
    except ValueError:
        return False


def _lsof_stderr_fatal(stderr):
    for line in (stderr or "").splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith("lsof: WARNING:") or "Output information may be incomplete" in stripped:
            continue
        return True
    return False


def _is_deterministic_quarantine_reason(reason):
    return bool(_DETERMINISTIC_QUARANTINE_RE.search(str(reason or "")))


class Blocked(RuntimeError):
    pass


class GuardUnavailable(ValueError):
    """A preflight check could not establish that the component is idle."""


def now():
    return datetime.now().astimezone().isoformat(timespec="seconds")


def path(value):
    return Path(value).expanduser()


class Store:
    def __init__(self, root):
        self.root = root
        root.mkdir(parents=True, mode=0o700, exist_ok=True)
        if root.is_symlink() or root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077:
            raise ValueError("state directory must be private and user-owned")

    @contextmanager
    def lock(self, name, exclusive=True, nonblocking=True):
        with (self.root / (name + ".lock")).open("a") as stream:
            mode = fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH
            try:
                fcntl.flock(stream, mode | (fcntl.LOCK_NB if nonblocking else 0))
            except BlockingIOError as exc:
                raise Blocked(name + " is in use") from exc
            yield stream

    def read(self, name, default=None):
        try:
            return json.loads((self.root / name).read_text())
        except FileNotFoundError:
            return default

    def remove(self, name):
        (self.root / name).unlink(missing_ok=True)

    def write(self, name, data):
        fd, tmp = tempfile.mkstemp(dir=self.root)
        try:
            with os.fdopen(fd, "w") as stream:
                json.dump(data, stream, ensure_ascii=False, indent=2)
                stream.write("\n")
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(tmp, self.root / name)
        finally:
            Path(tmp).unlink(missing_ok=True)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def build_http_opener(url, follow_redirects=False):
    local = _is_local_host(urlsplit(url).hostname)
    handlers = [ProxyHandler({}) if local else ProxyHandler()]
    if not follow_redirects:
        handlers.insert(0, NoRedirect())
    return build_opener(*handlers)


def request(url, headers=None, limit=HTTP_LIMIT, data=None, method=None, follow_redirects=False, timeout=15):
    local = _is_local_host(urlsplit(url).hostname)
    merged_headers = dict(headers or {})
    if not local and "User-Agent" not in merged_headers:
        merged_headers["User-Agent"] = "Sparkle/2.6.4 harness-maintenance/1.0"
    opener = build_http_opener(url, follow_redirects=follow_redirects)
    req = Request(url, data=data, headers=merged_headers, method=method)
    try:
        with opener.open(req, timeout=timeout) as res:
            body = res.read(limit + 1)
            if len(body) > limit:
                raise ValueError("response exceeded size limit")
            return res.status, body
    except HTTPError as exc:
        with exc:
            return exc.code, b""


def download_file(url, destination, max_bytes=256 * 1024 * 1024, timeout=180):
    opener = build_http_opener(url, follow_redirects=True)
    fd, tmp = tempfile.mkstemp(dir=destination.parent, prefix=destination.name + ".")
    total = 0
    headers = {} if _is_local_host(urlsplit(url).hostname) else {"User-Agent": "Sparkle/2.6.4 harness-maintenance/1.0"}
    try:
        with os.fdopen(fd, "wb") as out, opener.open(Request(url, headers=headers), timeout=timeout) as res:
            if res.status != 200:
                raise ValueError("HTTP " + str(res.status))
            while True:
                chunk = res.read(256 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise ValueError("download exceeded size limit")
                out.write(chunk)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, destination)
    finally:
        Path(tmp).unlink(missing_ok=True)


def fetch_json(url, headers=None, allow_list=False):
    status, body = request(url, headers, follow_redirects=True)
    if status != 200:
        raise ValueError("HTTP " + str(status))
    payload = json.loads(body)
    if allow_list and isinstance(payload, list):
        return payload
    if not isinstance(payload, dict):
        raise ValueError("unexpected JSON shape")
    return payload


def health_payload(body):
    if body.strip().lower() == b"ok":
        return True
    payload = json.loads(body)
    if not isinstance(payload, dict) or payload.get("ok") is False or payload.get("healthy") is False:
        return False
    return payload.get("ok") is True or payload.get("healthy") is True or payload.get("status") in ("ok", "healthy", "live")


def invoke(argv, timeout=15, cwd=None, env=None):
    result = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, cwd=cwd,
                            env=env, stdin=subprocess.DEVNULL)
    if result.returncode:
        raise ValueError("command exit " + str(result.returncode))
    return result.stdout.strip()


def version(text):
    match = re.search(r"(?<![\w.])v?(" + VERSION.pattern + r")(?![\w-]|\.\w)", text) if isinstance(text, str) else None
    if not match:
        raise ValueError("version unavailable")
    return match[1]


def version_key(text):
    match = VERSION.fullmatch(text)
    if not match:
        raise ValueError("unsupported version")
    fourth = int(match[4]) if match[4] is not None else 0
    parts = match[5].split(".") if match[5] else []
    return (
        int(match[1]),
        int(match[2]),
        int(match[3]),
        fourth,
        not parts,
        [(0, int(p)) if p.isdigit() else (1, p) for p in parts],
    )


def hub_address(config, endpoint):
    base = config["url"].rstrip("/")
    if urlsplit(base).scheme != "http" or urlsplit(base).hostname not in ("127.0.0.1", "::1", "localhost"):
        raise ValueError("Hub credentials require an HTTP loopback endpoint")
    headers = {}
    if config.get("passwordFile"):
        secret = path(config["passwordFile"]).read_text().strip()
        basic = base64.b64encode((config.get("username", "admin") + ":" + secret).encode())
        headers["Authorization"] = "Basic " + basic.decode()
    elif config.get("tokenFile"):
        token = path(config["tokenFile"]).read_text().strip()
        headers["Authorization"] = "Bearer " + token
    return base + endpoint, headers


def hub_get(config, endpoint):
    url, headers = hub_address(config, endpoint)
    last_exc = None
    for attempt in range(2):
        try:
            status, body = request(url, headers, follow_redirects=False, timeout=20)
            last_exc = None
            break
        except (OSError, URLError, TimeoutError) as exc:
            last_exc = exc
            if attempt == 0:
                time.sleep(0.5)
    if last_exc is not None:
        raise last_exc
    if status != 200:
        raise ValueError("HTTP " + str(status))
    data = json.loads(body)
    if not isinstance(data, dict) or data.get("ok") is not True:
        raise ValueError("Hub response missing success marker")
    return data


def hub_post(config, endpoint, payload):
    url, headers = hub_address(config, endpoint)
    encoded = json.dumps(payload).encode("utf-8")
    req_headers = {**headers, "Content-Type": "application/json"}
    status, body = request(url, req_headers, data=encoded, method="POST", follow_redirects=False)
    if status != 200:
        raise ValueError("HTTP " + str(status))
    data = json.loads(body)
    if not isinstance(data, dict) or data.get("ok") is not True:
        raise ValueError("Hub POST failed")
    return data


def rows(data, key):
    value = data.get(key)
    if not isinstance(value, list) or not all(isinstance(row, dict) for row in value):
        raise ValueError("invalid Hub field " + key)
    return value


def hub_connected(config):
    endpoint, headers = hub_address(config, "/api/events")
    opener = build_opener(NoRedirect(), ProxyHandler({}))
    for attempt in range(2):
        try:
            with opener.open(Request(endpoint, headers=headers), timeout=20) as stream:
                for _ in range(12):
                    line = stream.readline(HTTP_LIMIT + 1)
                    if not line or len(line) > HTTP_LIMIT:
                        break
                    if line.startswith(b"data: "):
                        frame = json.loads(line[6:])
                        if frame.get("type") == "connected":
                            return frame
                        break
            break
        except (OSError, URLError, TimeoutError):
            if attempt == 0:
                time.sleep(0.5)
                continue
            raise
    raise ValueError("Hub connected event unavailable")


def _assistant_thread_busy(config, thread, harnesses, ignore_ids):
    status = thread.get("status")
    if status in DONE | {"idle", "archived", "needs_review", None}:
        return False
    if harnesses is not None and len(harnesses) == 0:
        return False
    turns = thread.get("turns")
    if turns is None and (harnesses is not None or ignore_ids) and thread.get("id"):
        detail = hub_get(config, "/api/assistant/threads/" + quote(str(thread["id"]), safe=""))
        full_thread = detail.get("thread") if isinstance(detail.get("thread"), dict) else {}
        turns = full_thread.get("turns")
    if isinstance(turns, list) and turns:
        active_turns = [t for t in turns if isinstance(t, dict) and t.get("status") not in DONE | {"idle", None}]
        if not active_turns:
            return False
        for turn in active_turns:
            dispatches = [d for d in (turn.get("dispatches") or []) if isinstance(d, dict) and d.get("status") not in DONE]
            if ignore_ids and dispatches and all(d.get("runId") in ignore_ids or d.get("sessionId") in ignore_ids for d in dispatches):
                continue
            if harnesses is not None and dispatches:
                if not any(d.get("harness") in harnesses for d in dispatches):
                    continue
            elif harnesses is not None and not dispatches:
                routing = turn.get("routing") or {}
                if isinstance(routing, dict) and routing.get("harness") and routing.get("harness") not in harnesses:
                    continue
            return True
        return False
    if harnesses is not None and len(harnesses) == 0:
        return False
    return True


def hub_activity(config, harnesses=None, ignore_run_ids=None):
    ignore_ids = set(ignore_run_ids or ())
    scope = set(harnesses) if isinstance(harnesses, (list, tuple, set)) else None
    metrics = hub_get(config, "/api/health-metrics")
    assistant = hub_get(config, "/api/assistant/state?probe=0")
    interactions = hub_get(config, "/api/interactions")
    connected = hub_connected(config)
    final = hub_get(config, "/api/health-metrics")
    if type(final.get("activeRuns")) is not int or final.get("pid") != metrics.get("pid"):
        raise ValueError("Hub metrics unavailable or PID changed")
    if isinstance(final.get("pid"), bool) or not isinstance(final.get("pid"), int):
        raise ValueError("Hub PID unavailable")

    conn_runs = [
        row for row in rows(connected, "activeRuns")
        if row.get("runId") not in ignore_ids and row.get("sessionId") not in ignore_ids
    ]
    if scope is not None:
        scoped_runs = [row for row in conn_runs if row.get("harness") in scope]
        active_runs = sum(row.get("status") == "running" for row in scoped_runs)
        unsettled = sum(row.get("status") not in DONE for row in scoped_runs)
    else:
        unsettled = sum(row.get("status") not in DONE for row in conn_runs)
        raw_max = max(metrics["activeRuns"], final["activeRuns"])
        if ignore_ids:
            active_runs = sum(row.get("status") == "running" for row in conn_runs)
        else:
            active_runs = max(raw_max, sum(row.get("status") == "running" for row in conn_runs))

    inter_a = [
        row for row in rows(interactions, "interactions")
        if row.get("runId") not in ignore_ids and (scope is None or row.get("harness") in scope)
    ]
    inter_b = [
        row for row in rows(connected, "pendingInteractions")
        if row.get("runId") not in ignore_ids and (scope is None or row.get("harness") in scope)
    ]
    assistant_busy = sum(
        _assistant_thread_busy(config, row, scope, ignore_ids)
        for row in rows(assistant, "threads")
    )
    return {
        "pid": final["pid"],
        "activeRuns": active_runs,
        "unsettledRuns": unsettled,
        "pendingInteractions": max(len(inter_a), len(inter_b)),
        "assistantActive": assistant_busy,
    }


@contextmanager
def hub_maintenance_lease(config, reason, harnesses=None):
    """Keep new Hub dispatches out until the supplied live operation finishes."""
    token = ""
    try:
        gate = hub_get(config, "/api/maintenance")
        if gate.get("draining") is True:
            raise Blocked("Hub maintenance lease is already active")
        if type(gate.get("pendingAdmissions")) is not int:
            raise GuardUnavailable("Hub admission counter is unavailable")
        response = hub_post(config, "/api/maintenance", {
            "draining": True, "ttlSec": 180, "reason": reason,
        })
        token = response.get("token", "")
        pid = gate.get("pid")
        if not token or type(pid) is not int or response.get("pid") != pid:
            raise GuardUnavailable("Hub maintenance lease identity changed")
    except GuardUnavailable:
        if token:
            try:
                hub_post(config, "/api/maintenance", {"draining": False, "token": token})
            except (OSError, ValueError):
                pass
        raise
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        if token:
            try:
                hub_post(config, "/api/maintenance", {"draining": False, "token": token})
            except (OSError, ValueError):
                pass
        raise GuardUnavailable("Hub maintenance admission could not be established") from exc

    def require_drained():
        try:
            activity = hub_activity(config, harnesses=harnesses)
            gate = hub_get(config, "/api/maintenance")
            if (activity["pid"] != pid or gate.get("pid") != pid or gate.get("draining") is not True
                    or type(gate.get("remainingMs")) is not int or gate["remainingMs"] < 40_000
                    or type(gate.get("pendingAdmissions")) is not int):
                raise GuardUnavailable("Hub maintenance lease could not be verified")
        except GuardUnavailable:
            raise
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            raise GuardUnavailable("Hub maintenance activity could not be verified") from exc
        if gate["pendingAdmissions"] or any(value for name, value in activity.items() if name != "pid"):
            raise Blocked("Hub still has work during maintenance admission drain")

    try:
        require_drained()
        yield require_drained
    finally:
        try:
            hub_post(config, "/api/maintenance", {"draining": False, "token": token})
        except (OSError, ValueError):
            print("Hub maintenance lease release failed; lease expires automatically", file=sys.stderr)


def process_rows():
    output = invoke(["/bin/ps", "-ww", "-axo", "pid=,ppid=,command="])
    entries = []
    for line in output.splitlines():
        parts = line.strip().split(maxsplit=2)
        if len(parts) == 3:
            entries.append((int(parts[0]), int(parts[1]), parts[2]))
    if not entries:
        raise ValueError("empty process table")
    return entries


def _pid_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def guard_report(cfg, item, ignore_run_ids=None):
    sources = [cfg.get("guard", {}), item.get("guard", {}), item.get("managed", {})]
    hub_scope = None
    for source in sources:
        if "hubHarnesses" in source:
            hub_scope = source["hubHarnesses"]
    if cfg.get("hub"):
        if hub_scope is None and not ignore_run_ids:
            activity = hub_activity(cfg["hub"])
        else:
            activity = hub_activity(
                cfg["hub"],
                harnesses=None if hub_scope in (None, "*") else hub_scope,
                ignore_run_ids=ignore_run_ids,
            )
    else:
        activity = None
    if not activity and not cfg.get("guard", {}).get("isolated"):
        raise ValueError("Hub activity check not configured")

    processes = process_rows()
    parent_map = {pid: ppid for pid, ppid, _ in processes}
    self_lineage = {os.getpid()}
    cur = os.getpid()
    while cur in parent_map and parent_map[cur] not in self_lineage and parent_map[cur] > 1:
        cur = parent_map[cur]
        self_lineage.add(cur)
    patterns = [re.compile(pattern) for source in sources for pattern in source.get("processPatterns", [])]
    excludes = [re.compile(pattern) for source in sources for pattern in source.get("excludeProcessPatterns", [])]
    matched = {
        pid for pid, _, cmd in processes
        if pid not in self_lineage
        and any(pattern.search(cmd) for pattern in patterns)
        and not any(ex.search(cmd) for ex in excludes)
    }
    if activity and any(source.get("guardBridgeChildren") for source in sources):
        matched.update(
            pid for pid, ppid, cmd in processes
            if ppid == activity["pid"] and pid not in self_lineage
            and not any(ex.search(cmd) for ex in excludes)
        )
    descendants = set(matched)
    while True:
        more = {pid for pid, parent, _ in processes if parent in descendants} - descendants
        if not more:
            break
        descendants.update(more)

    locks = {
        name for source in sources for pattern in source.get("lockGlobs", [])
        for name in glob.glob(str(path(pattern)), recursive=True)
    }
    for source in sources:
        pid_regex = re.compile(source.get("livePidLockRegex", r"\.(\d+)\.lock$"))
        for pattern in source.get("livePidLockGlobs", []):
            for candidate in glob.glob(str(path(pattern)), recursive=True):
                m = pid_regex.search(candidate)
                if not m or _pid_alive(int(m.group(1))):
                    locks.add(candidate)

    held_patterns = [re.compile(pattern) for source in sources for pattern in source.get("heldLockPatterns", [])]
    if held_patterns:
        opened = invoke(["/usr/sbin/lsof", "-nP", "-Fn", "-u", getpass.getuser()], timeout=15)
        locks.update(
            line[1:] for line in opened.splitlines()
            if line.startswith("n") and any(pattern.search(line[1:]) for pattern in held_patterns)
        )

    connections = {}
    for source in sources:
        for port in source.get("listenerPorts", []):
            cmd = ["/usr/sbin/lsof", "-nP", "-a", "-iTCP:" + str(port), "-sTCP:ESTABLISHED", "-Fn"]
            result = subprocess.run(cmd, capture_output=True, text=True, timeout=12)
            if _lsof_stderr_fatal(result.stderr) or result.returncode not in (0, 1):
                raise ValueError("established connections could not be inspected")
            connections[str(port)] = sum(
                line.startswith("n") and line.split("->")[0].endswith(":" + str(port))
                for line in result.stdout.splitlines()
            )

    custom_busy = False
    for source in sources:
        guard_cmd = source.get("guardCommand")
        if guard_cmd:
            argv = [str(path(arg)) if arg.startswith("~") else arg for arg in guard_cmd]
            res = subprocess.run(argv, capture_output=True, text=True, timeout=45, stdin=subprocess.DEVNULL)
            if res.returncode == 75:
                custom_busy = True
            elif res.returncode != 0:
                script_arg = next((a for a in argv[1:] if a and not a.startswith("-")), argv[0])
                _record_subprocess_diag(cfg, f"guard:{Path(script_arg).name}", res.returncode, res.stderr, res.stdout)
                raise GuardUnavailable(f"custom activity check exited {res.returncode}")

    report = {
        "hub": activity,
        "matchingProcesses": len(matched),
        "descendantProcesses": len(descendants - matched),
        "lockFiles": len(locks),
        "establishedInbound": connections,
    }
    if custom_busy:
        report["customGuardBusy"] = True
    return report


def require_idle(cfg, item, ignore_run_ids=None):
    try:
        evidence = guard_report(cfg, item, ignore_run_ids=ignore_run_ids)
    except GuardUnavailable:
        raise
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        raise GuardUnavailable(f"could not verify activity: {type(exc).__name__}") from exc
    if (
        evidence["matchingProcesses"]
        or evidence["descendantProcesses"]
        or evidence["lockFiles"]
        or evidence.get("customGuardBusy")
        or any(evidence["establishedInbound"].values())
        or any(value for key, value in (evidence["hub"] or {}).items() if key != "pid")
    ):
        hub = evidence["hub"] or {}
        counts = {
            "runs": max(hub.get("activeRuns", 0), hub.get("unsettledRuns", 0)),
            "interactions": hub.get("pendingInteractions", 0),
            "assistant": hub.get("assistantActive", 0),
            "processes": evidence["matchingProcesses"] + evidence["descendantProcesses"],
            "locks": evidence["lockFiles"],
            "connections": sum(evidence["establishedInbound"].values()),
            "customGuardBusy": evidence.get("customGuardBusy", False),
        }
        raise Blocked("active work: " + json.dumps(counts, separators=(",", ":")))


def git_revision(folder):
    return invoke(["/usr/bin/git", "-C", str(folder), "rev-parse", "--short=12", "HEAD"])


def mcp_response(body):
    try:
        payload = json.loads(body)
    except (UnicodeDecodeError, json.JSONDecodeError):
        payload = None
    if isinstance(payload, dict) and payload.get("id") == 1:
        return payload
    for event in body.decode("utf-8").replace(chr(13) + chr(10), chr(10)).split(chr(10) * 2):
        data = chr(10).join(line[5:].lstrip() for line in event.splitlines() if line.startswith("data:"))
        if not data:
            continue
        try:
            payload = json.loads(data)
        except json.JSONDecodeError:
            continue
        if isinstance(payload, dict) and payload.get("id") == 1:
            return payload
    raise ValueError("MCP initialize response unavailable")


def check(spec, cfg):
    kind = spec["kind"]
    if kind == "plist":
        with path(spec["path"]).open("rb") as stream:
            data = plistlib.load(stream)
        raw_ver = str(data["CFBundleShortVersionString"])
        try:
            norm_ver = version(raw_ver)
        except ValueError:
            norm_ver = raw_ver
        return {"version": norm_ver, "build": data.get("CFBundleVersion")}
    if kind == "json":
        return {"version": version(json.loads(path(spec["path"]).read_text())[spec["key"]])}
    if kind in {"command", "status-command"}:
        argv = [str(path(arg)) if arg.startswith("~") else arg for arg in spec["argv"]]
        output = invoke(argv, timeout=spec.get("timeout", 15), env={**os.environ, **spec.get("env", {})})
        if kind == "status-command":
            result = json.loads(output)
            if not isinstance(result, dict) or type(result.get("needsReload")) is not bool:
                raise ValueError("status command must return a boolean needsReload")
            return {
                "needsReload": result["needsReload"],
                **{key: result[key] for key in spec.get("fields", [])
                   if type(result.get(key)) in (bool, int)
                   or (isinstance(result.get(key), str) and VERSION.fullmatch(result[key]))},
            }
        if spec.get("expect") == "integer":
            return {"count": int(output.strip() or "0")}
        return {"version": version(output)}
    if kind == "git":
        return {"revision": git_revision(path(spec["path"]))}
    if kind == "digest":
        return {"revision": hashlib.sha256(path(spec["path"]).read_bytes()).hexdigest()[:16]}
    if kind == "launchd":
        payload = invoke(["/bin/launchctl", "print", "gui/" + str(os.getuid()) + "/" + spec["label"]])
        state = re.search(r"^\s*state = ([\w -]+)$", payload, re.MULTILINE)
        return {"state": state[1] if state else "loaded"}
    if kind == "tcp":
        with socket.create_connection(("127.0.0.1", spec["port"]), timeout=4):
            return {"listening": True}
    if kind in {"http", "runtime-http", "runtime-mcp"}:
        url = spec.get("url")
        if kind in {"runtime-http", "runtime-mcp"}:
            url = json.loads(path(spec["path"]).read_text())["url"]
            parsed = urlsplit(url)
            if parsed.scheme != "http" or parsed.hostname not in ("127.0.0.1", "::1", "localhost"):
                raise ValueError("unexpected runtime URL")
            endpoint = spec.get("endpoint", "/mcp" if kind == "runtime-mcp" else "")
            if endpoint and not endpoint.startswith("/"):
                raise ValueError("unexpected runtime endpoint")
            url = f"{parsed.scheme}://{parsed.netloc}" + endpoint
        if kind == "runtime-mcp":
            payload = {
                "jsonrpc": "2.0", "id": 1, "method": "initialize",
                "params": {"protocolVersion": spec.get("protocolVersion", "2025-06-18"),
                           "capabilities": {}, "clientInfo": {"name": "harness-maintenance", "version": "1.0.0"}},
            }
            code, body = request(url, {"Content-Type": "application/json",
                                       "Accept": "application/json, text/event-stream"},
                                 data=json.dumps(payload).encode(), method="POST", timeout=spec.get("timeout", 15))
            if code != 200:
                raise ValueError("MCP initialize HTTP " + str(code))
            response = mcp_response(body)
            if not isinstance(response.get("result"), dict) or response.get("error"):
                raise ValueError("MCP initialize failed")
            result = response["result"]
            server = result.get("serverInfo")
            if not isinstance(server, dict) or not isinstance(server.get("name"), str) or not server["name"]:
                raise ValueError("MCP server identity unavailable")
            if spec.get("serverName") and server["name"] != spec["serverName"]:
                raise ValueError("unexpected MCP server identity")
            if not isinstance(result.get("protocolVersion"), str) or not result["protocolVersion"]:
                raise ValueError("MCP protocol version unavailable")
            return {"http": code, "serverName": server["name"], "version": version(str(server.get("version", ""))),
                    "protocolVersion": result["protocolVersion"]}
        code, body = request(url)
        expected = spec.get("expect", "health")
        if expected == "reachable":
            if code not in spec.get("codes", [200, 401, 403]):
                raise ValueError("HTTP " + str(code))
        elif code != 200 or (expected == "health" and not health_payload(body)):
            raise ValueError("HTTP " + str(code) + " or unexpected health response")
        values = {"http": code}
        if expected == "json" or spec.get("fields") or spec.get("listField"):
            data = json.loads(body)
            if not isinstance(data, dict):
                raise ValueError("expected JSON object")
            if spec.get("object"):
                data = data.get(spec["object"])
                if not isinstance(data, dict):
                    raise ValueError("expected nested JSON object")
            if field := spec.get("listField"):
                entries = data.get(field)
                if not isinstance(entries, list) or not entries:
                    raise ValueError("expected a nonempty JSON list")
                values["count"] = len(entries)
            for key in spec.get("fields", []):
                if type(data.get(key)) in (int, bool, str):
                    values[key] = data[key]
            for key in spec.get("expectTrue", []):
                if data.get(key) is not True:
                    raise ValueError(f"expected {key} to be true")
        return values
    if kind == "hub":
        if spec["field"] == "activity":
            return hub_activity(cfg["hub"])
        if spec["field"] == "maintenance":
            url, headers = hub_address(cfg["hub"], "/api/maintenance")
            code, body = request(url, headers, follow_redirects=False)
            if code == 404:
                return {
                    "draining": False,
                    "bootDigest": "legacy",
                    "diskDigest": "pending-reload",
                    "needsReload": True,
                    "maintenanceGateAvailable": False,
                }
            if code != 200:
                raise ValueError("HTTP " + str(code))
            data = json.loads(body)
            if not isinstance(data, dict) or data.get("ok") is not True:
                raise ValueError("Hub response missing success marker")
            return {
                "draining": bool(data.get("draining")),
                "bootDigest": str(data.get("bootDigest") or ""),
                "diskDigest": str(data.get("diskDigest") or ""),
                "needsReload": bool(data.get("needsReload")),
                "maintenanceGateAvailable": True,
            }
    raise ValueError("unknown probe kind")


def probe_error(exc):
    if isinstance(exc, (ValueError, Blocked)) and not isinstance(exc, json.JSONDecodeError):
        message = str(exc)
        if re.fullmatch(r"[a-zA-Z0-9 _.:/-]{1,140}", message) and not isinstance(exc, UnicodeError):
            return message
    return type(exc).__name__


def _record_subprocess_diag(cfg, label, returncode, stderr="", stdout=""):
    state_dir = cfg.get("stateDir") if isinstance(cfg, dict) else None
    if not state_dir:
        return
    raw = ""
    for stream in (stderr or "", stdout or ""):
        if isinstance(stream, bytes):
            stream = stream.decode("utf-8", errors="replace")
        for line in stream.splitlines():
            stripped = line.strip()
            if stripped:
                raw = stripped
                break
        if raw:
            break
    if raw.startswith("{"):
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict) and isinstance(parsed.get("error"), str):
                raw = parsed["error"]
        except ValueError:
            pass
    redacted = re.sub(
        r"([?&](?:access_token|token|key|secret)=)[^&\s]+",
        r"\1<redacted>",
        raw,
        flags=re.I,
    )
    redacted = re.sub(
        r"((?:token|key|secret|password|authorization)\s*[:=]\s*)(?:(?:Bearer|Basic|Token)\s+)?[^\s&]+",
        r"\1<redacted>",
        redacted,
        flags=re.I,
    )
    redacted = re.sub(r"\b((?:Bearer|Basic|Token)\s+)\S+", r"\1<redacted>", redacted, flags=re.I)
    summary = re.sub(r"\s+", " ", redacted).strip()[:240]
    try:
        root = path(state_dir)
        if root.is_dir() and not root.is_symlink():
            log_file = root / "upgrader-errors.log"
            fd = os.open(log_file, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            with os.fdopen(fd, "a", encoding="utf-8") as stream:
                stream.write(f"{now()} {label} exit={returncode} {summary}\n")
    except OSError:
        pass


def _cmp_os_version(a, b):
    pa = [int(x) for x in a.split(".")]
    pb = [int(x) for x in b.split(".")]
    n = max(len(pa), len(pb))
    pa += [0] * (n - len(pa))
    pb += [0] * (n - len(pb))
    return (pa > pb) - (pa < pb)


def candidate_quarantine(store, component):
    entry = (store.read("quarantined.json", {}) or {}).get(component)
    if not entry:
        return None
    reason = entry.get("reason", "")
    if re.fullmatch(r"custom guard failed exit -?\d+", reason):
        # Older runners recorded a preflight failure as a failure of the candidate itself.
        return None
    is_deterministic = entry.get("deterministic") is True or _is_deterministic_quarantine_reason(reason)
    if not is_deterministic:
        recorded_at = entry.get("at")
        if isinstance(recorded_at, str) and recorded_at:
            try:
                parsed = datetime.fromisoformat(recorded_at)
                if parsed.tzinfo is None:
                    parsed = parsed.astimezone()
                age = (datetime.now(parsed.tzinfo) - parsed).total_seconds()
                if age >= QUARANTINE_TTL_SECONDS:
                    return None
            except ValueError:
                pass
    return entry


def _extract_json_path(payload, dotted_path):
    current = payload
    for part in str(dotted_path).split("."):
        if isinstance(current, list) and part.isdigit():
            idx = int(part)
            if idx >= len(current):
                raise ValueError("JSON list index out of range")
            current = current[idx]
        elif isinstance(current, dict) and part in current:
            current = current[part]
        else:
            raise ValueError("missing JSON version field")
    return version(str(current))


def resolve_upstream_version(item, local_version):
    if package := item.get("npm"):
        metadata = fetch_json("https://registry.npmjs.org/" + quote(package, safe="@") + "/latest")
        if metadata.get("name") != package:
            raise ValueError("unexpected npm package")
        return version(metadata["version"])
    if release := item.get("github"):
        if not re.fullmatch(r"[\w.-]+/[\w.-]+", release):
            raise ValueError("invalid GitHub release repository")
        metadata = fetch_json(
            "https://api.github.com/repos/" + release + "/releases/latest",
            {"Accept": "application/vnd.github+json"},
        )
        return version(metadata["tag_name"].removeprefix("v"))
    upstream = item.get("upstream")
    if not isinstance(upstream, dict):
        return None
    kind = upstream.get("kind")
    if kind == "sparkle":
        status, body = request(upstream["url"], follow_redirects=True)
        if status != 200:
            raise ValueError("HTTP " + str(status))
        root = ET.fromstring(body)
        try:
            host_arch = invoke(["/usr/bin/uname", "-m"]).strip()
            host_os = invoke(["/usr/bin/sw_vers", "-productVersion"]).strip()
        except Exception:
            host_arch, host_os = "", ""
        candidates = []
        for elem in root.findall(".//item"):
            req_arch = [v.strip() for v in (elem.findtext(SPARKLE_NS + "hardwareRequirements") or "").split(",") if v.strip()]
            if host_arch and req_arch and host_arch not in req_arch:
                continue
            min_os = (elem.findtext(SPARKLE_NS + "minimumSystemVersion") or "").strip()
            max_os = (elem.findtext(SPARKLE_NS + "maximumSystemVersion") or "").strip()
            if host_os:
                try:
                    if (min_os and _cmp_os_version(host_os, min_os) < 0) or (max_os and _cmp_os_version(host_os, max_os) > 0):
                        continue
                except ValueError:
                    pass
            enclosure = elem.find("enclosure")
            fields = [elem.findtext(SPARKLE_NS + "shortVersionString"),
                      enclosure.attrib.get(SPARKLE_NS + "shortVersionString", "") if enclosure is not None else "",
                      elem.findtext(SPARKLE_NS + "version"), elem.findtext("title")]
            for short in fields:
                if not short:
                    continue
                try:
                    candidates.append(version(short))
                    break
                except ValueError:
                    continue
        if not candidates:
            raise ValueError("sparkle version unavailable")
        return max(candidates, key=version_key)
    if kind == "omaha":
        app_id = upstream["appId"]
        tag = upstream.get("tag", "")
        cur_ver = local_version or "0.0.0.0"
        xml_req = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<request protocol="3.0" updater="Keystone" updaterversion="1.3.18.216" ismachine="0">'
            '<os platform="mac" version="15.2" arch="arm64"/>'
            f'<app appid="{app_id}" version="{cur_ver}" tag="{tag}"><updatecheck/></app>'
            "</request>"
        ).encode("utf-8")
        status, body = request(
            upstream.get("url", "https://tools.google.com/service/update2"),
            headers={"Content-Type": "text/xml", "User-Agent": "GoogleSoftwareUpdate/1.3.18.216"},
            data=xml_req,
            method="POST",
            follow_redirects=True,
        )
        if status != 200:
            raise ValueError("HTTP " + str(status))
        root = ET.fromstring(body)
        uc = root.find(".//updatecheck")
        if uc is None:
            raise ValueError("omaha updatecheck missing")
        uc_status = uc.attrib.get("status", "")
        if uc_status == "noupdate":
            if not local_version:
                raise ValueError("omaha noupdate without local version")
            return local_version
        manifest = uc.find("manifest")
        if uc_status == "ok" and manifest is not None and manifest.attrib.get("version"):
            return version(manifest.attrib["version"])
        raise ValueError("omaha status " + uc_status)
    if kind == "json_url":
        payload = fetch_json(upstream["url"], allow_list=True)
        return _extract_json_path(payload, upstream["field"])
    raise ValueError("unknown upstream kind")


def inspect_item(item, cfg, store):
    observations = []
    for spec in item.get("checks", []):
        try:
            observations.append({"name": spec["name"], "ok": True, **check(spec, cfg)})
        except Exception as exc:
            observations.append({"name": spec["name"], "ok": False, "error": probe_error(exc)})
    alerts = [
        {"state": "probe_failed", "check": entry["name"], "reason": entry["error"]}
        for entry in observations if not entry["ok"]
    ]
    result = {"id": item["id"], "checks": observations, "alerts": alerts, "notes": item.get("notes")}
    if item.get("autoUpgrade"):
        result["autoUpgrade"] = True
    if item.get("managed"):
        managed = active_release(store, item["id"])
        if managed:
            result["managedVersion"] = managed["version"]
    quarantined = candidate_quarantine(store, item["id"])
    if quarantined:
        result["quarantined"] = quarantined
    primary_checks = [
        entry for entry in observations
        if entry.get("name") in ("app", "installed-cli", "installed-package", "windows-live-version", "bridge-runtime")
    ]
    if primary_checks:
        local = next((entry["version"] for entry in primary_checks if entry.get("ok") and entry.get("version")), None)
    else:
        local = next((entry["version"] for entry in observations if entry.get("ok") and entry.get("version")), None)
    if local:
        result["installed"] = local
    if item.get("npm") or item.get("github") or item.get("upstream"):
        try:
            latest = resolve_upstream_version(item, local)
            if latest:
                result.update(latest=latest, installed=local)
                if local and version_key(latest) > version_key(local):
                    alert = {"state": "update_available", "installed": local, "latest": latest}
                    if quarantined and quarantined.get("version") == latest:
                        alert["quarantined"] = True
                        recorded_at = quarantined.get("at")
                        if isinstance(recorded_at, str) and recorded_at:
                            try:
                                parsed = datetime.fromisoformat(recorded_at)
                                if parsed.tzinfo is None:
                                    parsed = parsed.astimezone()
                                age_hours = round(max(0.0, (datetime.now(parsed.tzinfo) - parsed).total_seconds()) / 3600.0, 1)
                                alert["quarantinedHours"] = age_hours
                                if age_hours >= 24.0:
                                    alert["quarantinedStale"] = True
                            except ValueError:
                                pass
                    alerts.append(alert)
        except Exception as exc:
            alerts.append({"state": "upstream_unavailable", "reason": probe_error(exc)})
    if any(entry.get("needsReload") is True for entry in observations if entry.get("ok")):
        reload_entry = next((entry for entry in observations if entry.get("ok") and entry.get("needsReload") is True), {})
        drift_id = reload_entry.get("diskDigest") or reload_entry.get("diskVersion") or ""
        alert = {"state": "reload_needed"}
        if drift_id:
            alert["targetDigest"] = str(drift_id)
        alerts.append(alert)
    return result


def desktop_alert(cfg, title, body):
    command = cfg.get("notificationCommand")
    if not command:
        return "not_configured"
    try:
        invoke([str(path(command)), title, body], timeout=6)
        return "submitted"
    except (OSError, ValueError, subprocess.SubprocessError):
        return "unavailable"


def inspect(cfg, store, silent=False):
    with store.lock("inspection"):
        with ThreadPoolExecutor(max_workers=6) as pool:
            items = list(pool.map(lambda item: inspect_item(item, cfg, store), cfg["items"]))
        issues = sorted(
            json.dumps({"id": row["id"], **alert}, ensure_ascii=False, sort_keys=True)
            for row in items for alert in row["alerts"]
        )
        previous = store.read("inspection.json", {})
        stale_quarantined = sorted({
            row["id"]
            for row in items
            for alert in row["alerts"]
            if alert.get("quarantinedStale") is True
        })
        quarantine_reminder_due = False
        if stale_quarantined:
            last_rem = previous.get("lastQuarantineReminderAt")
            if not isinstance(last_rem, str) or not last_rem:
                quarantine_reminder_due = True
            else:
                try:
                    parsed_rem = datetime.fromisoformat(last_rem)
                    if parsed_rem.tzinfo is None:
                        parsed_rem = parsed_rem.astimezone()
                    if (datetime.now(parsed_rem.tzinfo) - parsed_rem).total_seconds() >= 24 * 3600:
                        quarantine_reminder_due = True
                except ValueError:
                    quarantine_reminder_due = True
        report = {
            "at": now(),
            "items": items,
            "issues": [json.loads(issue) for issue in issues],
            "notification": "unchanged",
            **({"lastQuarantineReminderAt": previous["lastQuarantineReminderAt"]} if isinstance(previous.get("lastQuarantineReminderAt"), str) else {}),
        }
        def _strip_volatile_alert_fields(issue_list):
            cleaned = []
            for item_issue in issue_list:
                copy = dict(item_issue)
                copy.pop("quarantinedHours", None)
                cleaned.append(json.dumps(copy, ensure_ascii=False, sort_keys=True))
            return sorted(cleaned)
        if (
            previous.get("notification") == "unavailable"
            or quarantine_reminder_due
            or _strip_volatile_alert_fields(report["issues"]) != _strip_volatile_alert_fields(previous.get("issues", []))
        ):
            affected = sorted({json.loads(issue)["id"] for issue in issues})
            title = "Harness Hub 隔离超期提醒" if quarantine_reminder_due else "Harness Hub 例行巡检"
            body = (
                "以下组件隔离已超过 24 小时，请修复升级补丁 · " + "、".join(stale_quarantined)
                if quarantine_reminder_due
                else ("请查看巡检记录 · " + "、".join(affected) if affected else "所有组件健康且已无待处理告警")
            )
            report["notification"] = desktop_alert(
                cfg,
                title,
                body,
            )
            if quarantine_reminder_due and report["notification"] != "unavailable":
                report["lastQuarantineReminderAt"] = report["at"]
        store.write("inspection.json", report)
        history = store.read("inspection-history.json", [])
        store.write("inspection-history.json", [*history[-29:], {
            "at": report["at"], "issues": report["issues"], "items": len(items),
        }])
        if not silent:
            print(json.dumps({"at": report["at"], "items": len(items), "issues": len(issues), "file": "inspection.json"}))
        return report


def isolated_env(work, bin_dir):
    return {
        "HOME": str(work),
        "TMPDIR": str(work),
        "PATH": str(bin_dir) + ":/usr/bin:/bin",
        "XDG_CONFIG_HOME": str(work / "config"),
        "XDG_CACHE_HOME": str(work / "cache"),
        "XDG_DATA_HOME": str(work / "data"),
        "CI": "1",
        "COPILOT_AUTO_UPDATE": "false",
        "DISABLE_AUTOUPDATER": "1",
        "npm_config_cache": str(work / "npm-cache"),
        "npm_config_userconfig": str(work / "user.npmrc"),
        "npm_config_globalconfig": str(work / "global.npmrc"),
        "NPM_CONFIG_REGISTRY": "https://registry.npmjs.org",
    }


def protocol_smoke(argv, work, env, initialize, result_key):
    with subprocess.Popen(argv, cwd=work, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, bufsize=0) as child:
        deadline = time.monotonic() + 15
        response = b""
        try:
            child.stdin.write((json.dumps(initialize) + "\n").encode())
            while time.monotonic() < deadline:
                available, _, _ = select.select([child.stdout], [], [], max(0, deadline - time.monotonic()))
                if not available:
                    break
                chunk = os.read(child.stdout.fileno(), 8192)
                if not chunk:
                    break
                response += chunk
                if len(response) > HTTP_LIMIT:
                    raise ValueError("candidate protocol response too large")
                while b"\n" in response:
                    line, response = response.split(b"\n", 1)
                    frame = json.loads(line)
                    if frame.get("id") != 1:
                        continue
                    if isinstance(frame.get("result"), dict) and frame["result"].get(result_key):
                        return
                    raise ValueError("candidate protocol rejected initialization")
            raise ValueError("candidate protocol handshake failed")
        finally:
            child.stdin.close()
            try:
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()


def smoke(executable, expected, bin_name, bin_dir, work):
    env = isolated_env(work, bin_dir)
    actual = version(invoke([str(executable), "--version"], env=env, cwd=work))
    if actual != expected:
        raise ValueError("candidate version mismatch")
    help_args = {
        "codex": ["app-server", "--help"],
        "copilot": ["--help"],
        "claude": ["--help"],
        "gemini": ["--help"],
        "gemini-api": ["--help"],
    }[bin_name]
    output = invoke([str(executable), *help_args], env=env, cwd=work)
    marker = {
        "codex": "stdio",
        "copilot": "--acp",
        "claude": "--print",
        "gemini": "--prompt",
        "gemini-api": "gemini",
    }[bin_name]
    if marker.lower() not in output.lower():
        raise ValueError("candidate command smoke failed")
    if bin_name in {"gemini", "claude", "gemini-api"}:
        return
    if bin_name == "codex":
        protocol_args = ["app-server"]
        params = {"clientInfo": {"name": "harness-maintenance", "version": "1.0.0"}}
        result_key = "userAgent"
    else:
        protocol_args = ["--acp", "--stdio"]
        params = {"protocolVersion": 1, "clientCapabilities": {}}
        result_key = "agentInfo"
    initialize = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": params}
    protocol_smoke([str(executable), *protocol_args], work, env, initialize, result_key)


def active_release(store, component):
    pending = store.read("pending-" + component + ".json")
    return pending["previous"] if pending is not None else store.read("active-" + component + ".json")


def _sync_current_symlink(store, component, target_executable):
    current_dir = store.root / "current"
    current_dir.mkdir(exist_ok=True, mode=0o700)
    link_path = current_dir / component
    if not target_executable:
        link_path.unlink(missing_ok=True)
        return
    tmp_link = current_dir / (f".{component}.{os.getpid()}.tmp")
    tmp_link.unlink(missing_ok=True)
    tmp_link.symlink_to(str(path(target_executable)))
    os.replace(tmp_link, link_path)


def publish(store, component, candidate, verify, fallback=None):
    active = "active-" + component + ".json"
    pending = "pending-" + component + ".json"
    previous = active_release(store, component)

    def set_active(data):
        if data is None:
            store.remove(active)
            _sync_current_symlink(store, component, fallback)
        else:
            store.write(active, data)
            _sync_current_symlink(store, component, data.get("executable"))

    store.write(pending, {"previous": previous})
    try:
        set_active(candidate)
        saved = store.read(active)
        if saved != candidate:
            raise ValueError("activation readback mismatch")
        verify(saved)
        store.remove(pending)
    except Exception:
        set_active(previous)
        store.remove(pending)
        raise


def promote(store, component, candidate, validate, guard, details=None, fallback=None):
    with store.lock("run-" + component):
        guard()
        validate(candidate)
        guard()
        previous = active_release(store, component)
        record = {"executable": str(candidate), **(details or {})}
        if previous:
            record["previous"] = {key: value for key, value in previous.items() if key != "previous"}
        publish(store, component, record, lambda saved: validate(Path(saved["executable"])), fallback=fallback)


def prune_old_releases(store, component, keep=2):
    releases_dir = store.root / "releases"
    if not releases_dir.exists():
        return
    active = active_release(store, component) or {}
    protected = set()
    for rec in (active, active.get("previous") or {}):
        exe = rec.get("executable")
        if exe:
            try:
                rel = Path(exe).resolve().relative_to(releases_dir.resolve())
                protected.add(rel.parts[0])
            except Exception:
                pass
    try:
        procs = process_rows()
    except Exception:
        return
    candidates = sorted(
        [d for d in releases_dir.iterdir() if d.is_dir() and d.name.startswith(component + "-")],
        key=lambda d: d.stat().st_mtime,
        reverse=True,
    )
    for old_dir in candidates[keep:]:
        if old_dir.name in protected:
            continue
        real_prefix = str(old_dir.resolve())
        if any(real_prefix in cmd for _, _, cmd in procs):
            continue
        shutil.rmtree(old_dir, ignore_errors=True)


def _stage_github_tarball_binary(item, requested, release_dir, work):
    repo = item.get("github")
    managed = item.get("managed") or {}
    asset_tpl = managed["assetTemplate"]
    checksum_asset = managed.get("checksumsAsset", "checksums.txt")
    bin_name = managed["bin"]
    tag = "v" + requested
    asset_name = asset_tpl.format(version=requested, tag=tag)
    base_url = f"https://github.com/{repo}/releases/download/{tag}/"

    checksums_path = work / checksum_asset
    tar_path = work / asset_name
    download_file(base_url + checksum_asset, checksums_path, max_bytes=2 * 1024 * 1024)
    download_file(base_url + asset_name, tar_path, max_bytes=128 * 1024 * 1024)

    expected_sha = None
    for line in checksums_path.read_text().splitlines():
        parts = line.strip().split()
        if len(parts) >= 2 and parts[1].lstrip("*") == asset_name:
            expected_sha = parts[0].lower()
            break
    if not expected_sha or not re.fullmatch(r"[0-9a-f]{64}", expected_sha):
        raise ValueError("checksum entry unavailable")
    actual_sha = hashlib.sha256(tar_path.read_bytes()).hexdigest().lower()
    if actual_sha != expected_sha:
        raise ValueError("downloaded tarball SHA256 mismatch")

    bin_dest = release_dir / bin_name
    with tarfile.open(tar_path, "r:gz") as archive:
        member = next(
            (m for m in archive.getmembers() if m.isfile() and Path(m.name).name == bin_name),
            None,
        )
        if member is None:
            raise ValueError("binary missing from tarball")
        extracted = archive.extractfile(member)
        if extracted is None:
            raise ValueError("binary stream unavailable")
        bin_dest.write_bytes(extracted.read())
    bin_dest.chmod(0o755)
    return bin_dest


def _run_external_upgrader(cfg, store, item, requested, ignore_run_ids=None, scheduled=False):
    component = item["id"]
    ext = item["externalUpgrader"]
    require_idle(cfg, item, ignore_run_ids=ignore_run_ids)
    argv = [
        str(path(arg.format(version=requested))) if arg.startswith("~") else arg.format(version=requested)
        for arg in ext["argv"]
    ]
    if scheduled and ext.get("scheduledFlag"):
        argv.append(ext["scheduledFlag"])
    timeout = int(ext.get("timeout", 600))
    try:
        res = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired as exc:
        _record_subprocess_diag(cfg, f"upgrade:{component}", -1, exc.stderr or "", exc.stdout or "")
        raise GuardUnavailable("external upgrader timed out") from exc
    except OSError as exc:
        raise GuardUnavailable(f"external upgrader could not start: {type(exc).__name__}") from exc
    if res.returncode == 75:
        _record_subprocess_diag(cfg, f"upgrade:{component}", res.returncode, res.stderr, res.stdout)
        raise Blocked("external upgrader deferred because the component is busy")
    if res.returncode == 74:
        _record_subprocess_diag(cfg, f"upgrade:{component}", res.returncode, res.stderr, res.stdout)
        raise GuardUnavailable("external upgrader could not verify the preflight conditions")
    if res.returncode != 0:
        _record_subprocess_diag(cfg, f"upgrade:{component}", res.returncode, res.stderr, res.stdout)
        raise ValueError("external upgrader exit " + str(res.returncode))

    post = None
    failed = []
    version_mismatch = False
    reload_failed = False
    for attempt in range(3):
        post = inspect_item(item, cfg, store)
        failed = [a for a in post["alerts"] if a.get("state") == "probe_failed"]
        version_mismatch = bool(
            ext.get("verifyVersion", True)
            and post.get("installed") != requested
        )
        reload_failed = requested == "reload" and any(a.get("state") == "reload_needed" for a in post["alerts"])
        if (not failed and not version_mismatch and not reload_failed) or attempt == 2:
            break
        time.sleep(5)
    if failed or version_mismatch or reload_failed:
        rollback_ok = True
        if rollback_argv := ext.get("rollbackArgv"):
            rb = [str(path(a)) if a.startswith("~") else a for a in rollback_argv]
            try:
                rb_res = subprocess.run(rb, capture_output=True, text=True, timeout=300, stdin=subprocess.DEVNULL)
                rollback_ok = rb_res.returncode == 0
                if not rollback_ok:
                    _record_subprocess_diag(cfg, f"rollback:{component}", rb_res.returncode, rb_res.stderr, rb_res.stdout)
            except (OSError, subprocess.SubprocessError) as rb_exc:
                rollback_ok = False
                _record_subprocess_diag(
                    cfg,
                    f"rollback:{component}",
                    -1,
                    getattr(rb_exc, "stderr", "") or str(rb_exc),
                    getattr(rb_exc, "stdout", "") or "",
                )
        if not rollback_ok:
            raise ValueError("post-upgrade verification failed and rollback exited non-zero")
        raise ValueError("post-upgrade health or version verification failed")


def upgrade(cfg, store, item, requested, ignore_run_ids=None, scheduled=False):
    component = item["id"]
    if requested != "reload" and not VERSION.fullmatch(requested):
        raise Blocked("pinned version is invalid")
    bin_dir = path(cfg.get("nodeBinDir", "/opt/homebrew/opt/node@24/bin"))
    status = {"at": now(), "component": component, "version": requested}

    with store.lock("upgrade"):
        release = None
        promoted = False
        try:
            if item.get("externalUpgrader"):
                _run_external_upgrader(
                    cfg, store, item, requested,
                    ignore_run_ids=ignore_run_ids, scheduled=scheduled,
                )
                status.update(result="published")
            else:
                managed = item.get("managed") or {}
                name = managed.get("bin")
                kind = managed.get("kind", "npm")
                package = item.get("npm")
                if not name or (kind == "npm" and PACKAGES.get(package) != name):
                    raise Blocked("component or pinned version is not supported")

                with store.lock("run-" + component):
                    require_idle(cfg, item, ignore_run_ids=ignore_run_ids)
                releases = store.root / "releases"
                releases.mkdir(exist_ok=True, mode=0o700)
                release = Path(tempfile.mkdtemp(prefix=component + "-" + requested + "-", dir=releases))
                with tempfile.TemporaryDirectory(dir=store.root) as scratch:
                    work = Path(scratch)
                    if kind == "github-tarball":
                        candidate = _stage_github_tarball_binary(item, requested, release, work)
                    else:
                        env = isolated_env(work, bin_dir)
                        invoke([
                            str(bin_dir / "npm"), "install", "--prefix", str(release),
                            "--ignore-scripts", "--no-audit", "--no-fund", "--save-exact",
                            package + "@" + requested,
                        ], timeout=300, cwd=work, env=env)
                        claude_post = release / "node_modules" / "@anthropic-ai" / "claude-code" / "install.cjs"
                        if package == "@anthropic-ai/claude-code" and claude_post.exists():
                            invoke([str(bin_dir / "node"), str(claude_post)], timeout=30, cwd=claude_post.parent, env=env)
                        candidate = release / "node_modules" / ".bin" / name
                        if not candidate.resolve(strict=True).is_relative_to(release.resolve()):
                            raise ValueError("candidate points outside staged release")
                    validate = lambda binary: smoke(binary, requested, name, bin_dir, work)
                    validate(candidate)
                    entry = release / "cli"
                    entry.symlink_to(candidate.relative_to(release))
                    promote(
                        store,
                        component,
                        entry,
                        validate,
                        lambda: require_idle(cfg, item, ignore_run_ids=ignore_run_ids),
                        {"version": requested},
                        fallback=managed.get("fallback"),
                    )
                    promoted = True
                prune_old_releases(store, component)
                status.update(result="published")
        except Exception as exc:
            defer_check = isinstance(exc, GuardUnavailable)
            busy = isinstance(exc, Blocked)
            status.update(
                result="deferred_check" if defer_check else "blocked" if busy else "isolated",
                reason=str(exc) if busy else probe_error(exc),
            )
            if release:
                if not promoted:
                    shutil.rmtree(release, ignore_errors=True)
                else:
                    status["isolatedRelease"] = release.name
                prune_old_releases(store, component)
            store.write("upgrade.json", status)
            if not busy and not defer_check:
                desktop_alert(cfg, "Harness Hub 升级已拦截隔离", component + " " + requested + " · 原服务保持可用")
            raise

        quarantined = store.read("quarantined.json", {}) or {}
        if component in quarantined:
            quarantined.pop(component, None)
            store.write("quarantined.json", quarantined)
        store.write("upgrade.json", status)
        print(json.dumps(status, ensure_ascii=False))
        return status


def rollback(cfg, store, item, ignore_run_ids=None):
    component = item["id"]
    if item.get("externalUpgrader") and item["externalUpgrader"].get("rollbackArgv"):
        with store.lock("upgrade"):
            require_idle(cfg, item, ignore_run_ids=ignore_run_ids)
            rb = [str(path(a)) if a.startswith("~") else a for a in item["externalUpgrader"]["rollbackArgv"]]
            invoke(rb, timeout=300)
            post = inspect_item(item, cfg, store)
            if any(a.get("state") == "probe_failed" for a in post["alerts"]):
                raise ValueError("rollback verification failed")
            restored = post.get("installed", "previous")
            store.write("upgrade.json", {"at": now(), "component": component, "version": restored, "result": "rolled_back"})
            print("rolled back to " + str(restored))
            return

    managed = item.get("managed") or {}
    if not managed.get("bin"):
        raise Blocked("component has no managed launcher")
    bin_dir = path(cfg.get("nodeBinDir", "/opt/homebrew/opt/node@24/bin"))
    with store.lock("upgrade"), store.lock("run-" + component):
        require_idle(cfg, item, ignore_run_ids=ignore_run_ids)
        current = active_release(store, component)
        if not current:
            raise Blocked("no active managed release to roll back")
        previous = current.get("previous")
        binary = path(previous["executable"] if previous else managed["fallback"])
        with tempfile.TemporaryDirectory(dir=store.root) as scratch:
            work = Path(scratch)
            expected = previous["version"] if previous else version(
                invoke([str(binary), "--version"], env=isolated_env(work, bin_dir), cwd=work)
            )
            smoke(binary, expected, managed["bin"], bin_dir, work)
            require_idle(cfg, item, ignore_run_ids=ignore_run_ids)
            publish(
                store,
                component,
                previous,
                lambda _: smoke(binary, expected, managed["bin"], bin_dir, work),
                fallback=managed.get("fallback"),
            )
        store.write("upgrade.json", {"at": now(), "component": component, "version": expected, "result": "rolled_back"})
        print("rolled back to " + expected)


def maintain(cfg, store, only_component=None, ignore_run_ids=None, scheduled=False):
    with store.lock("maintain"):
        baseline = inspect(cfg, store, silent=True)
        by_id = {row["id"]: row for row in baseline["items"]}
        actions = []
        upgraded_labels = []

        for item in cfg["items"]:
            cid = item["id"]
            if only_component and cid != only_component:
                continue
            obs = by_id.get(cid, {})
            alerts = obs.get("alerts") or []
            versions = {key: obs[key] for key in ("installed", "latest") if obs.get(key)}
            failed = [a for a in alerts if a.get("state") in {"probe_failed", "upstream_unavailable"}]
            if not obs or failed:
                actions.append({
                    "component": cid, **versions, "result": "deferred_check",
                    **({"checks": failed} if obs else {"reason": "inspection result unavailable"}),
                })
                continue
            if not item.get("autoUpgrade"):
                actions.append({"component": cid, **versions, "result": "monitor_only"})
                continue
            if obs.get("latest") and not obs.get("installed"):
                actions.append({
                    "component": cid, **versions, "result": "deferred_check",
                    "reason": "installed version unavailable",
                })
                continue

            update_alert = next((a for a in alerts if a.get("state") == "update_available"), None)
            reload_alert = next((a for a in alerts if a.get("state") == "reload_needed"), None)
            if not update_alert and not (reload_alert and item.get("reloadOnDrift")):
                actions.append({"component": cid, **versions, "result": "current"})
                continue

            if not update_alert and reload_alert and any(row.get("maintenanceGateAvailable") is False for row in obs.get("checks", [])):
                actions.append({
                    "component": cid, "result": "deferred_check",
                    "reason": "Bridge admission gate is unavailable",
                })
                continue
            target = update_alert["latest"] if update_alert else "reload"
            quarantine_key = target
            if target == "reload" and reload_alert and reload_alert.get("targetDigest"):
                quarantine_key = "reload:" + str(reload_alert["targetDigest"])
            prior_version = obs.get("installed")
            q_entry = candidate_quarantine(store, cid)
            if q_entry and q_entry.get("version") == quarantine_key and (scheduled or not only_component):
                actions.append({
                    "component": cid,
                    "version": target,
                    "result": "quarantined_skip",
                    "reason": q_entry.get("reason", ""),
                })
                continue

            try:
                upgrade(
                    cfg, store, item, target,
                    ignore_run_ids=ignore_run_ids, scheduled=scheduled,
                )
                actions.append({
                    "component": cid,
                    "from": prior_version,
                    "version": target,
                    "result": "upgraded",
                })
                upgraded_labels.append(f"{cid}->{target}")
            except Blocked as exc:
                actions.append({
                    "component": cid,
                    "from": prior_version,
                    "version": target,
                    "result": "deferred_busy",
                    "reason": str(exc)[:200],
                })
            except (GuardUnavailable, URLError, TimeoutError, json.JSONDecodeError, subprocess.TimeoutExpired) as exc:
                actions.append({
                    "component": cid,
                    "from": prior_version,
                    "version": target,
                    "result": "deferred_check",
                    "reason": probe_error(exc),
                })
            except Exception as exc:
                reason = probe_error(exc)
                quarantined = store.read("quarantined.json", {}) or {}
                quarantined[cid] = {
                    "version": quarantine_key,
                    "at": now(),
                    "reason": reason,
                    "deterministic": _is_deterministic_quarantine_reason(reason),
                }
                store.write("quarantined.json", quarantined)
                actions.append({
                    "component": cid,
                    "from": prior_version,
                    "version": target,
                    "result": "quarantined_failed",
                    "reason": reason,
                })

        final_report = inspect(cfg, store, silent=True) if upgraded_labels else baseline
        summary = {
            "at": now(),
            "scheduled": scheduled,
            "actions": actions,
            "upgradedCount": len(upgraded_labels),
            "remainingIssues": len(final_report.get("issues", [])),
        }
        runs = store.read("maintenance-runs.json", []) or []
        store.write("maintenance-runs.json", [*runs[-49:], summary])
        if upgraded_labels:
            desktop_alert(cfg, "Harness 自动维护已完成升级", "、".join(upgraded_labels))
        print(json.dumps(summary, ensure_ascii=False))
        return summary


def maintain_until_idle(
    cfg,
    store,
    only_component=None,
    ignore_run_ids=None,
    scheduled=False,
    wait_idle_sec=0,
    poll_sec=60,
):
    deadline = time.monotonic() + max(0, wait_idle_sec)
    interval = max(1, poll_sec)
    while True:
        try:
            summary = maintain(
                cfg,
                store,
                only_component=only_component,
                ignore_run_ids=ignore_run_ids,
                scheduled=scheduled,
            )
        except Blocked:
            if wait_idle_sec <= 0 or time.monotonic() >= deadline:
                raise
            summary = {"actions": [{"result": "deferred_busy"}]}
        if wait_idle_sec <= 0:
            return summary
        actions = summary.get("actions") or []
        if not any(a.get("result") in {"deferred_busy", "deferred_check"} for a in actions):
            return summary
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return summary
        time.sleep(min(interval, remaining))


def run_cli(cfg, store, item, args):
    component = item["id"]
    managed = item.get("managed") or {}
    if not managed.get("bin"):
        raise Blocked("component has no managed launcher")
    with store.lock("run-" + component, exclusive=False, nonblocking=False) as lease:
        selected = active_release(store, component) or {}
        executable = selected.get("executable", managed.get("fallback"))
        if not executable:
            raise Blocked("no published release or fallback")
        if selected and not path(executable).resolve().is_relative_to((store.root / "releases").resolve()):
            raise Blocked("invalid published executable")
        env = dict(os.environ)
        if managed["bin"] == "copilot":
            env["COPILOT_AUTO_UPDATE"] = "false"
        if managed["bin"] == "claude":
            env["DISABLE_AUTOUPDATER"] = "1"
        if selected:
            env["PATH"] = str(path(cfg.get("nodeBinDir", "/opt/homebrew/opt/node@24/bin"))) + ":" + env.get("PATH", os.defpath)
        os.set_inheritable(lease.fileno(), True)
        os.execve(str(path(executable)), [str(path(executable)), *args], env)


def reload_bridge_safely(cfg):
    if not cfg.get("hub"):
        raise GuardUnavailable("Hub configuration required")
    try:
        maint = hub_get(cfg["hub"], "/api/maintenance")
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        raise GuardUnavailable("Bridge admission gate is unavailable") from exc
    if type(maint.get("needsReload")) is not bool or type(maint.get("draining")) is not bool:
        raise GuardUnavailable("Bridge admission gate response is invalid")
    if not maint.get("needsReload"):
        print(json.dumps({"ok": True, "result": "already_current", "bootDigest": maint.get("bootDigest")}))
        return
    if maint["draining"]:
        raise Blocked("Bridge already has a maintenance lease")
    token = ""
    try:
        activity = hub_activity(cfg["hub"])
        if any(value for key, value in activity.items() if key != "pid"):
            raise Blocked("Hub active work detected before drain")
        old_pid = activity["pid"]
        if maint.get("pid") != old_pid:
            raise GuardUnavailable("Bridge changed process during preflight")
        lease = hub_post(cfg["hub"], "/api/maintenance", {
            "draining": True, "ttlSec": 60, "reason": "routine-bridge-reload",
        })
        token = lease.get("token", "")
        recheck = hub_activity(cfg["hub"])
        status = hub_get(cfg["hub"], "/api/maintenance")
        if (
            not token or lease.get("pid") != old_pid or status.get("pid") != old_pid
            or recheck["pid"] != old_pid or status.get("draining") is not True
            or type(status.get("remainingMs")) is not int or status["remainingMs"] < 25_000
            or type(status.get("pendingAdmissions")) is not int
        ):
            raise GuardUnavailable("Bridge maintenance lease could not be verified")
        if status["pendingAdmissions"] or any(value for key, value in recheck.items() if key != "pid"):
            raise Blocked("Hub accepted work before the drain lease")
        label = cfg.get("bridgeLaunchdLabel", "local.harness-hub-bridge")
        invoke(["/bin/launchctl", "kickstart", "-k", f"gui/{os.getuid()}/{label}"], timeout=20)
    except (OSError, ValueError, Blocked, subprocess.SubprocessError) as exc:
        if token:
            try:
                hub_post(cfg["hub"], "/api/maintenance", {"draining": False, "token": token})
            except (OSError, ValueError):
                pass
        if isinstance(exc, (Blocked, GuardUnavailable)):
            raise
        raise GuardUnavailable("Bridge activity or restart could not be verified") from exc

    expected_digest = status.get("diskDigest")
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        time.sleep(0.6)
        try:
            post_act = hub_activity(cfg["hub"])
            post_maint = hub_get(cfg["hub"], "/api/maintenance")
            digest_ok = (not expected_digest) or (post_maint.get("bootDigest") == post_maint.get("diskDigest") == expected_digest)
            if post_act["pid"] != old_pid and not post_maint.get("needsReload") and not post_maint.get("draining") and digest_ok:
                print(json.dumps({"ok": True, "oldPid": old_pid, "newPid": post_act["pid"], "bootDigest": post_maint.get("bootDigest")}))
                return
        except Exception:
            continue
    raise ValueError("Bridge reload verification timed out")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=path, required=True)
    parser.add_argument("--allow-self-hub-run", action="append", default=[])
    ops = parser.add_subparsers(dest="action", required=True)
    ops.add_parser("inspect")
    maint_p = ops.add_parser("maintain")
    maint_p.add_argument("--component", default=None)
    maint_p.add_argument("--scheduled", action="store_true")
    maint_p.add_argument("--wait-idle-sec", type=int, default=0)
    maint_p.add_argument("--poll-sec", type=int, default=60)
    ops.add_parser("reload-bridge")
    ops.add_parser("guards").add_argument("component")
    ops.add_parser("rollback").add_argument("component")
    change = ops.add_parser("upgrade")
    change.add_argument("component")
    change.add_argument("version")
    change.add_argument("--scheduled", action="store_true")
    launch = ops.add_parser("run")
    launch.add_argument("component")
    launch.add_argument("args", nargs=argparse.REMAINDER)
    args = parser.parse_args()

    cfg = json.loads(args.config.read_text())
    ids = [row["id"] for row in cfg["items"]]
    if not all(ID.fullmatch(component) for component in ids) or len(set(ids)) != len(ids):
        parser.error("invalid or duplicate component")
    store = Store(path(cfg["stateDir"]))
    ignore_ids = [rid for rid in args.allow_self_hub_run if rid]

    if args.action == "inspect":
        inspect(cfg, store)
        return
    if args.action == "maintain":
        if args.component and args.component not in ids:
            parser.error("unknown component")
        maintain_until_idle(
            cfg,
            store,
            only_component=args.component,
            ignore_run_ids=ignore_ids,
            scheduled=args.scheduled,
            wait_idle_sec=args.wait_idle_sec,
            poll_sec=args.poll_sec,
        )
        return
    if args.action == "reload-bridge":
        with store.lock("bridge-reload"):
            reload_bridge_safely(cfg)
        return
    if args.component not in ids:
        parser.error("unknown component")
    item = cfg["items"][ids.index(args.component)]
    if args.action == "guards":
        print(json.dumps(guard_report(cfg, item, ignore_run_ids=ignore_ids), indent=2))
    elif args.action == "upgrade":
        upgrade(cfg, store, item, args.version, ignore_run_ids=ignore_ids, scheduled=args.scheduled)
    elif args.action == "rollback":
        rollback(cfg, store, item, ignore_run_ids=ignore_ids)
    else:
        run_cli(cfg, store, item, args.args[1:] if args.args[:1] == ["--"] else args.args)


if __name__ == "__main__":
    try:
        main()
    except Blocked as error:
        print(error, file=sys.stderr)
        sys.exit(75)
    except GuardUnavailable as error:
        print(probe_error(error), file=sys.stderr)
        sys.exit(74)
    except Exception as error:
        print(probe_error(error), file=sys.stderr)
        sys.exit(1)
