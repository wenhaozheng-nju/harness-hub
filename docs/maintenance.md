# Local maintenance / 本机维护

The macOS maintenance runner uses Python 3.9 or later and a user-owned JSON inventory to inspect versions and service health, run idle-gated side-by-side CLI upgrades, coordinate safe Bridge reloads through `/api/maintenance`, and quarantine broken upstream candidates before cutover. Upstream versions can be queried from npm, GitHub Releases, Sparkle appcasts, Google Omaha feeds, or JSON endpoints.

macOS 维护运行器基于 Python 3.9 及以上版本与用户私有的 JSON 清单，负责版本与健康探测、空闲门禁下的并排 CLI 升级、基于 `/api/maintenance` 入流锁的桥接服务平滑重载，以及切换前的异常候选自动隔离。上游版本源支持 npm、GitHub Releases、Sparkle appcast、Google Omaha 与通用 JSON 端点。

```json
{
  "stateDir": "~/.local/state/harness-hub/maintenance",
  "items": [
    {
      "id": "copilot-cli",
      "autoUpgrade": true,
      "npm": "@github/copilot",
      "checks": [
        {
          "name": "cli",
          "kind": "command",
          "argv": ["/absolute/path/to/copilot-shim", "--version"],
          "env": { "COPILOT_AUTO_UPDATE": "false" }
        }
      ],
      "managed": {
        "bin": "copilot",
        "fallback": "/absolute/path/to/fallback-copilot",
        "hubHarnesses": ["copilot"],
        "processPatterns": ["(^|/)[c]opilot([ ]+--acp|[ ]+-p|$)"]
      }
    }
  ]
}
```

```sh
python3 bin/harness_maintenance.py --config /path/to/local.json inspect
python3 bin/harness_maintenance.py --config /path/to/local.json maintain --scheduled
python3 bin/harness_maintenance.py --config /path/to/local.json reload-bridge
python3 -B tests/test_maintenance.py -v
```

Each `maintain` pass records an outcome for every selected component in `maintenance-runs.json`. The available outcomes include `monitor_only`, `current`, `deferred_busy`, `deferred_check`, and `upgraded`. Busy components and unavailable preflight checks are retried on later passes. Candidate installation or verification failures can quarantine a specific version. Direct upgrade commands exit with `75` when busy and `74` when a preflight check cannot establish safe conditions. External upgraders can use the same exit statuses to report their own preflight results.

每轮 `maintain` 为每个检查项在 `maintenance-runs.json` 中记录结果，包括仅巡检、已是最新版、繁忙延后、探针异常延后和已升级。繁忙和前置检查异常均会在后续维护窗口复查。候选安装或验证失败时可隔离该版本。直接升级命令遇到繁忙返回 `75`，无法确认前置条件返回 `74`。外部升级器也可用相同退出码报告自己的前置检查结果。

A service that supports `reloadOnDrift` can add a check with `kind: "status-command"` and an `argv` array pointing to a read-only probe. The probe must return a JSON object with boolean `needsReload`. The optional `fields` array names additional integer counters and boolean fields to record.

支持 `reloadOnDrift` 的服务可配置 `kind: "status-command"` 探针，并以 `argv` 指定只读命令。命令应输出包含布尔值 `needsReload` 的 JSON 对象。可用 `fields` 指定要记录的整数计数和布尔字段。

Bridge instances expose `GET /api/maintenance` and loopback-only `POST /api/maintenance` with automatic lease expiration. During an active drain lease, new turn submissions return HTTP `503` (`MAINTENANCE_DRAINING`) while read-only endpoints, SSE streams, and active-turn steering or interruption continue normally.

Bridge 服务提供 `GET /api/maintenance` 与仅限本机回环直连的 `POST /api/maintenance` 租约门禁，租约到期自动释放。排空期间新回合派发返回 HTTP `503`（`MAINTENANCE_DRAINING`），只读查询、SSE 事件流以及在途回合引导和中断保持正常通行。

Automatic Bridge reload requires a working admission endpoint and a verified drain lease. A running legacy Bridge needs a separate deployment window to load an admission-capable version.

Bridge 自动重载需要可用的入流门禁和已核实的排空租约。运行中的旧版 Bridge 要在单独的部署窗口加载具备入流门禁的版本。
