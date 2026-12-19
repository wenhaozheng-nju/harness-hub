#!/usr/bin/env python3
"""Read-only inventory and transactional publication of opt-in CLI releases."""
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
import socket
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


ID = re.compile(r"[a-z0-9][a-z0-9-]*\Z")
VERSION = re.compile(r"(\d+)\.(\d+)\.(\d+)(?:-([\w-]+(?:\.[\w-]+)*))?")
PACKAGES = {"@openai/codex": "codex", "@github/copilot": "copilot",
            "@google/gemini-cli": "gemini"}
DONE = {"completed", "error", "cancelled", "canceled", "interrupted", "stopped", "failed",
        "done", "partial", "needs_escalation", "direct_replied"}
HTTP_LIMIT = 12 * 1024 * 1024


class Blocked(RuntimeError):
    pass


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


def request(url, headers=None, limit=HTTP_LIMIT):
    # Credentials are accepted only on loopback and never sent to redirects.
    host = urlsplit(url).hostname
    try:
        local = ipaddress.ip_address(host).is_private
    except ValueError:
        local = host == "localhost"
    opener = build_opener(NoRedirect(), ProxyHandler({}) if local else ProxyHandler())
    try:
        with opener.open(Request(url, headers=headers or {}), timeout=12) as res:
            body = res.read(limit + 1)
            if len(body) > limit:
                raise ValueError("response exceeded size limit")
            return res.status, body
    except HTTPError as exc:
        with exc:
            return exc.code, b""


def fetch_json(url, headers=None):
    status, body = request(url, headers)
    if status != 200:
        raise ValueError("HTTP " + str(status))
    payload = json.loads(body)
    if not isinstance(payload, dict):
        raise ValueError("unexpected JSON shape")
    return payload


def health_payload(body):
    if body.strip().lower() == b"ok":
        return True
    payload = json.loads(body)
    if not isinstance(payload, dict) or payload.get("ok") is False or payload.get("healthy") is False:
        return False
    return payload.get("ok") is True or payload.get("healthy") is True or payload.get("status") in ("ok", "healthy")


def invoke(argv, timeout=12, cwd=None, env=None):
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
    parts = match[4].split(".") if match[4] else []
    return (int(match[1]), int(match[2]), int(match[3]), not parts,
            [(0, int(p)) if p.isdigit() else (1, p) for p in parts])


def hub_address(config, endpoint):
    base = config["url"].rstrip("/")
    if urlsplit(base).scheme != "http" or urlsplit(base).hostname not in ("127.0.0.1", "::1", "localhost"):
        raise ValueError("Hub credentials require an HTTP loopback endpoint")
    basic = base64.b64encode((config["username"] + ":" + path(config["passwordFile"]).read_text().strip()).encode())
    return base + endpoint, {"Authorization": "Basic " + basic.decode()}


def hub_get(config, endpoint):
    data = fetch_json(*hub_address(config, endpoint))
    if data.get("ok") is not True:
        raise ValueError("Hub response missing success marker")
    return data


def rows(data, key):
    value = data.get(key)
    if not isinstance(value, list) or not all(isinstance(row, dict) for row in value):
        raise ValueError("invalid Hub field " + key)
    return value


def hub_connected(config):
    endpoint, headers = hub_address(config, "/api/events")
    opener = build_opener(NoRedirect(), ProxyHandler({}))
    with opener.open(Request(endpoint, headers=headers), timeout=12) as stream:
        for _ in range(12):
            line = stream.readline(HTTP_LIMIT + 1)
            if not line or len(line) > HTTP_LIMIT:
                break
            if line.startswith(b"data: "):
                frame = json.loads(line[6:])
                if frame.get("type") == "connected":
                    return frame
                break
    raise ValueError("Hub connected event unavailable")


def hub_activity(config):
    metrics = hub_get(config, "/api/health-metrics")
    assistant = hub_get(config, "/api/assistant/state?probe=0")
    interactions = hub_get(config, "/api/interactions")
    connected = hub_connected(config)
    final = hub_get(config, "/api/health-metrics")
    if type(final.get("activeRuns")) is not int or final.get("pid") != metrics.get("pid"):
        raise ValueError("Hub metrics unavailable or PID changed")
    if isinstance(final.get("pid"), bool) or not isinstance(final.get("pid"), int):
        raise ValueError("Hub PID unavailable")
    return {
        "pid": final["pid"],
        "activeRuns": max(metrics["activeRuns"], final["activeRuns"]),
        "unsettledRuns": sum(row.get("status") not in DONE for row in rows(connected, "activeRuns")),
        "pendingInteractions": max(len(rows(interactions, "interactions")),
                                   len(rows(connected, "pendingInteractions"))),
        "assistantActive": sum(row.get("status") not in DONE | {"idle", "archived", "needs_review"}
                               for row in rows(assistant, "threads")),
    }


def process_rows():
    output = invoke(["/bin/ps", "-ww", "-axo", "pid=,ppid=,command="])
    entries = []
    for line in output.splitlines():
        pid, parent, command = line.strip().split(maxsplit=2)
        entries.append((int(pid), int(parent), command))
    if not entries:
        raise ValueError("empty process table")
    return entries


def guard_report(cfg, item):
    sources = [cfg.get("guard", {}), item.get("guard", {}), item.get("managed", {})]
    activity = hub_activity(cfg["hub"]) if cfg.get("hub") else None
    if not activity and not cfg.get("guard", {}).get("isolated"):
        raise ValueError("Hub activity check not configured")
    processes = process_rows()
    patterns = [re.compile(pattern) for source in sources for pattern in source.get("processPatterns", [])]
    # The maintenance CLI and its temporary version probes are gone before this check.
    matched = {pid for pid, _, cmd in processes if pid != os.getpid()
               and any(pattern.search(cmd) for pattern in patterns)}
    if activity and any(source.get("guardBridgeChildren") for source in sources):
        matched.update(pid for pid, ppid, _ in processes if ppid == activity["pid"]
                       and pid != os.getpid())
    descendants = set(matched)
    while True:
        more = {pid for pid, parent, _ in processes if parent in descendants} - descendants
        if not more:
            break
        descendants.update(more)
    locks = {name for source in sources for pattern in source.get("lockGlobs", [])
             for name in glob.glob(str(path(pattern)), recursive=True)}
    held_patterns = [re.compile(pattern) for source in sources
                     for pattern in source.get("heldLockPatterns", [])]
    if held_patterns:
        opened = invoke(["/usr/sbin/lsof", "-nP", "-Fn", "-u", getpass.getuser()], timeout=15)
        locks.update(line[1:] for line in opened.splitlines() if line.startswith("n")
                     and any(pattern.search(line[1:]) for pattern in held_patterns))
    connections = {}
    for source in sources:
        for port in source.get("listenerPorts", []):
            cmd = ["/usr/sbin/lsof", "-nP", "-a", "-iTCP:" + str(port), "-sTCP:ESTABLISHED", "-Fn"]
            result = subprocess.run(cmd, capture_output=True, text=True, timeout=12)
            if result.stderr or result.returncode not in (0, 1):
                raise ValueError("established connections could not be inspected")
            connections[str(port)] = sum(line.startswith("n") and line.split("->")[0].endswith(":" + str(port))
                                         for line in result.stdout.splitlines())
    return {"hub": activity, "matchingProcesses": len(matched),
            "descendantProcesses": len(descendants - matched), "lockFiles": len(locks),
            "establishedInbound": connections}


def require_idle(cfg, item):
    evidence = guard_report(cfg, item)
    if (evidence["matchingProcesses"] or evidence["descendantProcesses"] or evidence["lockFiles"]
            or any(evidence["establishedInbound"].values())
            or any(value for key, value in (evidence["hub"] or {}).items() if key != "pid")):
        raise Blocked("activity or locks detected: " + json.dumps(evidence, separators=(",", ":")))


def git_revision(folder):
    return invoke(["/usr/bin/git", "-C", str(folder), "rev-parse", "--short=12", "HEAD"])


def check(spec, cfg):
    kind = spec["kind"]
    if kind == "plist":
        with path(spec["path"]).open("rb") as stream:
            data = plistlib.load(stream)
        return {"version": data["CFBundleShortVersionString"], "build": data.get("CFBundleVersion")}
    if kind == "json":
        return {"version": version(json.loads(path(spec["path"]).read_text())[spec["key"]])}
    if kind == "command":
        argv = [str(path(arg)) if arg.startswith("~") else arg for arg in spec["argv"]]
        output = invoke(argv, env={**os.environ, **spec.get("env", {})})
        return {"version": version(output)}
    if kind == "git":
        return {"revision": git_revision(path(spec["path"]))}
    if kind == "digest":
        return {"revision": hashlib.sha256(path(spec["path"]).read_bytes()).hexdigest()[:16]}
    if kind == "launchd":
        # Read status only. Keep launchd output (which may contain secrets) out of reports.
        payload = invoke(["/bin/launchctl", "print", "gui/" + str(os.getuid()) + "/" + spec["label"]])
        state = re.search(r"^\s*state = ([\w -]+)$", payload, re.MULTILINE)
        return {"state": state[1] if state else "loaded"}
    if kind == "tcp":
        with socket.create_connection(("127.0.0.1", spec["port"]), timeout=4):
            return {"listening": True}
    if kind in {"http", "runtime-http"}:
        url = spec.get("url")
        if kind == "runtime-http":
            url = json.loads(path(spec["path"]).read_text())["url"]
            parsed = urlsplit(url)
            if parsed.scheme != "http" or parsed.hostname not in ("127.0.0.1", "::1", "localhost"):
                raise ValueError("unexpected runtime URL")
            url = f"{parsed.scheme}://{parsed.netloc}" + spec.get("endpoint", "")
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
                if type(data.get(key)) in (int, bool):
                    values[key] = data[key]
        return values
    if kind == "hub":
        if spec["field"] == "activity":
            return hub_activity(cfg["hub"])
    raise ValueError("unknown probe kind")


def probe_error(exc):
    # Keep config paths, raw responses, environment, arguments, and credentials out of reports.
    if isinstance(exc, (ValueError, Blocked)) and not isinstance(exc, json.JSONDecodeError):
        message = str(exc)
        if re.fullmatch(r"[a-zA-Z0-9 _:-]{1,120}", message) and not isinstance(exc, UnicodeError):
            return message
    return type(exc).__name__


def inspect_item(item, cfg, store):
    observations = []
    for spec in item.get("checks", []):
        try:
            observations.append({"name": spec["name"], "ok": True, **check(spec, cfg)})
        except Exception as exc:
            observations.append({"name": spec["name"], "ok": False, "error": probe_error(exc)})
    alerts = [{"state": "probe_failed", "check": entry["name"], "reason": entry["error"]}
              for entry in observations if not entry["ok"]]
    result = {"id": item["id"], "checks": observations, "alerts": alerts, "notes": item.get("notes")}
    if item.get("managed"):
        managed = active_release(store, item["id"])
        if managed:
            result["managedVersion"] = managed["version"]
    local = next((entry["version"] for entry in observations if entry.get("version")), None)
    if item.get("npm") or item.get("github"):
        try:
            if package := item.get("npm"):
                metadata = fetch_json("https://registry.npmjs.org/" + quote(package, safe="@") + "/latest")
                if metadata.get("name") != package:
                    raise ValueError("unexpected npm package")
                latest = version(metadata["version"])
            else:
                release = item["github"]
                if not re.fullmatch(r"[\w.-]+/[\w.-]+", release):
                    raise ValueError("invalid GitHub release repository")
                metadata = fetch_json("https://api.github.com/repos/" + release + "/releases/latest",
                                      {"Accept": "application/vnd.github+json"})
                latest = version(metadata["tag_name"].removeprefix("v"))
            result.update(latest=latest, installed=local)
            if local and version_key(latest) > version_key(local):
                alerts.append({"state": "update_available", "installed": local, "latest": latest})
        except Exception as exc:
            alerts.append({"state": "upstream_unavailable", "reason": probe_error(exc)})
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


def inspect(cfg, store):
    with store.lock("inspection"):
        with ThreadPoolExecutor(max_workers=6) as pool:
            items = list(pool.map(lambda item: inspect_item(item, cfg, store), cfg["items"]))
        issues = sorted(json.dumps({"id": row["id"], **alert}, ensure_ascii=False, sort_keys=True)
                        for row in items for alert in row["alerts"])
        previous = store.read("inspection.json", {})
        report = {"at": now(), "items": items, "issues": [json.loads(issue) for issue in issues],
                  "notification": "unchanged"}
        if (previous.get("notification") == "unavailable"
                or issues != [json.dumps(issue, ensure_ascii=False, sort_keys=True) for issue in previous.get("issues", [])]):
            affected = sorted({json.loads(issue)["id"] for issue in issues})
            report["notification"] = desktop_alert(cfg, "Harness Hub 例行巡检",
                "请查看巡检记录 · " + "、".join(affected) if affected else "巡检告警已恢复")
        store.write("inspection.json", report)
        history = store.read("inspection-history.json", [])
        store.write("inspection-history.json", [*history[-29:], {
            "at": report["at"], "issues": report["issues"], "items": len(items),
        }])
        print(json.dumps({"at": report["at"], "items": len(items), "issues": len(issues), "file": "inspection.json"}))


def isolated_env(work, bin_dir):
    return {"HOME": str(work), "TMPDIR": str(work), "PATH": str(bin_dir) + ":/usr/bin:/bin",
            "XDG_CONFIG_HOME": str(work / "config"), "XDG_CACHE_HOME": str(work / "cache"),
            "XDG_DATA_HOME": str(work / "data"), "CI": "1", "COPILOT_AUTO_UPDATE": "false",
            "npm_config_cache": str(work / "npm-cache"),
            "npm_config_userconfig": str(work / "user.npmrc"),
            "npm_config_globalconfig": str(work / "global.npmrc"),
            "NPM_CONFIG_REGISTRY": "https://registry.npmjs.org"}


def protocol_smoke(argv, work, env, initialize, result_key):
    with subprocess.Popen(argv, cwd=work, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, bufsize=0) as child:
        deadline = time.monotonic() + 12
        response = b""
        try:
            child.stdin.write((json.dumps(initialize) + "\n").encode())
            # Some servers discard queued responses on EOF. Keep stdin open until the reply.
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
    args = {"codex": ["app-server", "--help"], "copilot": ["--help"], "gemini": ["--help"]}[bin_name]
    output = invoke([str(executable), *args], env=env, cwd=work)
    marker = {"codex": "stdio", "copilot": "--acp", "gemini": "--prompt"}[bin_name]
    if marker not in output:
        raise ValueError("candidate command smoke failed")
    if bin_name == "gemini":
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


def publish(store, component, candidate, verify):
    active = "active-" + component + ".json"
    pending = "pending-" + component + ".json"
    previous = active_release(store, component)

    def set_active(data):
        if data is None:
            store.remove(active)
        else:
            store.write(active, data)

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


def promote(store, component, candidate, validate, guard, details=None):
    with store.lock("run-" + component):
        guard()
        validate(candidate)
        guard()
        previous = active_release(store, component)
        record = {"executable": str(candidate), **(details or {})}
        if previous:
            record["previous"] = {key: value for key, value in previous.items() if key != "previous"}
        # While an activation is pending, launchers use the previous release even after a crash.
        publish(store, component, record, lambda saved: validate(Path(saved["executable"])))


def upgrade(cfg, store, item, requested):
    package = item.get("npm")
    name = item.get("managed", {}).get("bin")
    if not name or PACKAGES.get(package) != name or not VERSION.fullmatch(requested):
        raise Blocked("component or pinned version is not supported")
    component = item["id"]
    bin_dir = path(cfg.get("nodeBinDir", "/opt/homebrew/opt/node@24/bin"))
    status = {"at": now(), "component": component, "version": requested}
    with store.lock("upgrade"):
        release = None
        try:
            with store.lock("run-" + component):
                require_idle(cfg, item)
            releases = store.root / "releases"
            releases.mkdir(exist_ok=True, mode=0o700)
            release = Path(tempfile.mkdtemp(prefix=component + "-", dir=releases))
            with tempfile.TemporaryDirectory(dir=store.root) as scratch:
                work = Path(scratch)
                env = isolated_env(work, bin_dir)
                # Package installation never writes into an existing installation or runs lifecycle hooks.
                invoke([str(bin_dir / "npm"), "install", "--prefix", str(release), "--ignore-scripts",
                        "--no-audit", "--no-fund", "--save-exact", package + "@" + requested],
                       timeout=240, cwd=work, env=env)
                candidate = release / "node_modules" / ".bin" / name
                if not candidate.resolve(strict=True).is_relative_to(release):
                    raise ValueError("candidate points outside staged release")
                validate = lambda binary: smoke(binary, requested, name, bin_dir, work)
                validate(candidate)
                # Construct and smoke the launch path inside the isolated release before publication.
                entry = release / "cli"
                entry.symlink_to(candidate.relative_to(release))
                promote(store, component, entry, validate, lambda: require_idle(cfg, item), {"version": requested})
            status.update(result="published")
        except Exception as exc:
            # Failed releases have no consumer link. Leave their files for diagnosis.
            status.update(result="blocked" if isinstance(exc, Blocked) else "isolated",
                          reason=str(exc) if isinstance(exc, Blocked) else probe_error(exc))
            if release:
                status["isolatedRelease"] = release.name
            store.write("upgrade.json", status)
            if not isinstance(exc, Blocked):
                desktop_alert(cfg, "Harness Hub 升级失败", component + " " + requested + " · 已隔离候选版本")
            raise
        store.write("upgrade.json", status)
        print(json.dumps(status, ensure_ascii=False))


def rollback(cfg, store, item):
    component = item["id"]
    managed = item.get("managed") or {}
    if not managed.get("bin"):
        raise Blocked("component has no managed launcher")
    bin_dir = path(cfg.get("nodeBinDir", "/opt/homebrew/opt/node@24/bin"))
    with store.lock("upgrade"), store.lock("run-" + component):
        require_idle(cfg, item)
        current = active_release(store, component)
        if not current:
            raise Blocked("no active managed release to roll back")
        previous = current.get("previous")
        binary = path(previous["executable"] if previous else managed["fallback"])
        with tempfile.TemporaryDirectory(dir=store.root) as scratch:
            work = Path(scratch)
            expected = previous["version"] if previous else version(
                invoke([str(binary), "--version"], env=isolated_env(work, bin_dir), cwd=work))
            smoke(binary, expected, managed["bin"], bin_dir, work)
            require_idle(cfg, item)
            publish(store, component, previous, lambda _: smoke(binary, expected, managed["bin"], bin_dir, work))
        store.write("upgrade.json", {"at": now(), "component": component, "version": expected,
                                     "result": "rolled_back"})
        print("rolled back to " + expected)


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
        if selected and not path(executable).resolve().is_relative_to(store.root / "releases"):
            raise Blocked("invalid published executable")
        env = dict(os.environ)
        if managed["bin"] == "copilot":
            env["COPILOT_AUTO_UPDATE"] = "false"
        if selected:
            env["PATH"] = str(path(cfg.get("nodeBinDir", "/opt/homebrew/opt/node@24/bin"))) + ":" + env.get("PATH", os.defpath)
        # Keep the shared lease across exec for the managed process lifetime.
        os.set_inheritable(lease.fileno(), True)
        os.execve(str(path(executable)), [str(path(executable)), *args], env)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=path, required=True)
    ops = parser.add_subparsers(dest="action", required=True)
    ops.add_parser("inspect")
    ops.add_parser("guards").add_argument("component")
    ops.add_parser("rollback").add_argument("component")
    change = ops.add_parser("upgrade")
    change.add_argument("component")
    change.add_argument("version")
    launch = ops.add_parser("run")
    launch.add_argument("component")
    launch.add_argument("args", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    cfg = json.loads(args.config.read_text())
    ids = [row["id"] for row in cfg["items"]]
    if not all(ID.fullmatch(component) for component in ids) or len(set(ids)) != len(ids):
        parser.error("invalid or duplicate component")
    store = Store(path(cfg["stateDir"]))
    if args.action == "inspect":
        inspect(cfg, store)
        return
    if args.component not in ids:
        parser.error("unknown component")
    item = cfg["items"][ids.index(args.component)]
    if args.action == "guards":
        print(json.dumps(guard_report(cfg, item), indent=2))
    elif args.action == "upgrade":
        upgrade(cfg, store, item, args.version)
    elif args.action == "rollback":
        rollback(cfg, store, item)
    else:
        run_cli(cfg, store, item, args.args[1:] if args.args[:1] == ["--"] else args.args)


if __name__ == "__main__":
    try:
        main()
    except Blocked as error:
        print(error, file=sys.stderr)
        sys.exit(75)
    except Exception as error:
        print(probe_error(error), file=sys.stderr)
        sys.exit(1)
