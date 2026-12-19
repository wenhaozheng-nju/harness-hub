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

Each `maintain` pass evaluates health probes first, skips unhealthy items, defers busy components with exit status `75` for the next idle window, and quarantines any candidate version that fails isolated staging or protocol smoke checks so subsequent runs keep the live installation intact. `publish` atomically updates both `active-<id>.json` and `current/<id>` symlinks and rolls back automatically if post-switch verification fails.

每轮 `maintain` 先完成健康探测，遇到繁忙在途任务以退出码 `75` 自动延后至下一空闲窗口，遇到预演或协议冒烟失败则将该上游版本写入隔离记录并保持现网版本可用。发布阶段同步原子更新 `active-<id>.json` 与 `current/<id>` 软链，切换后复验失败立即自动回退。

Bridge instances expose `GET /api/maintenance` and loopback-only `POST /api/maintenance` with automatic lease expiration. During an active drain lease, new turn submissions return HTTP `503` (`MAINTENANCE_DRAINING`) while read-only endpoints, SSE streams, and active-turn steering or interruption continue normally.

Bridge 服务提供 `GET /api/maintenance` 与仅限本机回环直连的 `POST /api/maintenance` 租约门禁，租约到期自动释放。排空期间新回合派发返回 HTTP `503`（`MAINTENANCE_DRAINING`），只读查询、SSE 事件流以及在途回合引导和中断保持正常通行。
