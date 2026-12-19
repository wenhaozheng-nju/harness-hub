# Local maintenance / 本机维护

The optional macOS maintenance runner uses Python 3.9 or later and a user-owned JSON inventory. Schedule only `inspect` with launchd. It records versions, health checks and recent reports in a private local state directory. Stable upstream versions can be read from npm or GitHub Releases. A failed probe is recorded even if the remaining probes succeed. A site may configure an absolute `notificationCommand` to receive the title and body as arguments.

macOS 可选维护命令使用 Python 3.9 及以上版本和用户自建的 JSON 清单。定时任务执行 `inspect`，在用户私有状态目录写入版本、健康检查与近期巡检摘要。支持查询 npm 或 GitHub Releases 的稳定版本。单项探测失败会写入报告。可用 `notificationCommand` 指定接收标题和正文参数的本地程序。

Start with an inventory like this:

```json
{
  "stateDir": "~/.local/state/harness-hub/maintenance",
  "items": [
    {
      "id": "copilot-cli",
      "npm": "@github/copilot",
      "checks": [
        {
          "name": "cli",
          "kind": "command",
          "argv": ["/absolute/path/to/copilot", "--version"],
          "env": { "COPILOT_AUTO_UPDATE": "false" }
        }
      ]
    }
  ]
}
```

```sh
python3 bin/harness_maintenance.py --config /path/to/local.json inspect
python3 -B tests/test_maintenance.py -v
```

A managed CLI requires a pinned version, the matching supported npm package, a `managed` object with a binary name and fallback, and site-specific process and lock checks. Add the `hub` connection settings only after verifying the authenticated health-metrics, interaction, assistant and SSE response shapes for your bridge. An unavailable or incompatible activity probe blocks publication. Set `guard.isolated` only for an isolated installation with its own state directory and launch path. Use the runner's `run` command as the consumer entry point to participate in the runtime lock. `guards` reports blockers. `upgrade` and `rollback` are on-demand commands.

托管 CLI 需要固定版本、受支持的 npm 包、包含二进制名和回退路径的 `managed` 配置，以及本站进程和锁检测项。参照实际 Bridge 验证认证后的活动指标、待答交互、助手和 SSE 契约，再配置 `hub`。活动探针不可用或不兼容时会拒绝发布。`guard.isolated` 用于拥有独立状态目录和启动入口的隔离安装。消费者使用 `run` 入口持有运行租约。`guards` 报告阻塞项，`upgrade` 和 `rollback` 按需执行。

Managed npm releases are installed side by side, with lifecycle scripts disabled. The candidate runs version and protocol checks in an isolated home. A failed check after activation restores the earlier entry while its runtime lock is still held. Pending activations survive interruption by retaining the previous entry for consumers. Production desktop bundles, services, shared interpreters and Windows hosts require their own owner-controlled admission and deployment process.

托管 npm 版本并排安装，禁用安装生命周期脚本。在隔离 HOME 检查版本和协议。激活后冒烟失败会在运行锁释放前恢复旧入口。激活被中断时，启动器继续使用上一已确认入口。桌面应用、服务、共享解释器和 Windows 主机由各自的生产部署流程管理。
