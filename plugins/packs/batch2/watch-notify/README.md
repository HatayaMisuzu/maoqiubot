# Watch & Notify (`watch-notify`)

This package provides an importable Skill for workflows built on monitoring and notification MCP services that the owner has already connected. Its isolated Node backend demonstrates a real, demand driven file watcher with debouncing, persistent event deduplication, a receipt outbox, bounded retry backoff, cancellation, and a minimal webhook sender.

## Delivery status

- **A — directly usable SDK v1 subset:** `src/host-events.js` optionally relays the existing `tool.finished`, `task.communication`, and `task.delivery` metadata through an event adapter. A scoped condition checker examines these metadata records only within the calling thread/project. `forwardedTypes` defaults to an empty list, so no event subscriptions or timers are created until explicitly configured. The adapter registers no tools and performs no network or file monitoring. It stores at most 128 event hashes and scope metadata in `ctx.dataDir` for restart deduplication. No delivery acknowledgement is provided by the SDK emit callback; the host owns durable event inbox processing.
- **B — importable Skill:** the `watch-notify` Skill can be imported with `hostApi: 1`. It guides use of already configured MCP services. It does not claim a monitor exists until that service returns a real acknowledgement.
- **C — independent backend:** `src/runtime.js`, `src/file-source.js`, and `src/webhook.js` are tested outside the host. The host cannot safely use them yet: `PluginContext` has no authorized directory grant, secret service, scoped background notification grant, or async task handle. Global event/checker contributions reject project scoped plugin imports. Import this package globally; the checker enforces each invocation's thread/project scope.

No website, RSS, GitHub, uptime, process, desktop, ntfy, or Apprise source is bundled. For remote monitoring, connect the chosen service through the normal owner MCP setup, then use the Skill. Do not add a parallel polling scheduler.

## Standalone backend

The host integration boundary is an explicit `source.start(emit, signal)` plus a notification callback. The controlled file-wait adapter passes only the current authorized file root. The standalone webhook backend remains unregistered until a destination-authorized notification bridge exists. `watchFileSource()` observes one existing regular file under a supplied root; it reads metadata only and emits a short summary without the path or contents. It starts only after the first subscription and stops after the last subscription is removed. Network errors and webhook failures are delivery failures, never change events.

`createWatchRuntime()` persists bounded event IDs and notification receipt state under a caller supplied private data path. Keep that path inside the plugin's private data directory. Persisted state does not contain credentials or remote destinations. Receipt retry delays are bounded and end after the configured attempt limit; failed receipts remain visible in `status()` and `retry(eventId)` is an explicit recovery hook. The outbox holds at most 256 events; saturation sets `status().lastError` and requires operator attention. This backend is not a lossless audit log. A webhook callback accepts no authentication headers, rejects URL credentials and redirects, and treats a 2xx response as its receipt.

The webhook authorization callback is mandatory. A future host bridge must validate DNS/IP policy and destination grants at send time; URL string matching alone is not sufficient protection against DNS rebinding. Plain HTTP is allowed only for loopback integration tests.

## Install and verify

Import the ZIP through the normal plugin review flow. Connect the actual monitoring and notification MCP services separately. The Skill cannot create those connections or approve their permissions.

In the extracted source directory, run:

```sh
npm test
```

The tests create a temporary file and a real loopback HTTP server. They do not claim access to any external account or monitoring service.

## Dependencies and upstreams

Runtime and tests use only Node.js built-ins; no third party source is bundled and no install scripts run. Exact runtime requirement: Node.js `>=20.19.0`. See [DEPS_LOCK.md](DEPS_LOCK.md), [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), and [COMPATIBILITY.md](COMPATIBILITY.md).

Possible separately operated services from the audit are changedetection.io, Uptime Kuma, and Apprise. They are not dependencies of this package and are not redistributed here. Their versions, deployment security, Windows support, licenses, and advisories must be checked for the specific deployment before connecting them; this package makes no claim that they were installed or security audited.

## Configure the A subset

After import, review the code digest and enable it using the host's normal code-trust flow. Set `forwardedTypes` to a selected array such as `["task.delivery"]`. Use checker `plugin:watch_notify__host_event` with `args.type: "task.delivery"` and optionally `args.afterEventId` equal to the last observed digest. Adapter `plugin:watch_notify__host_events` emits `watch.host_event`. This is a bounded metadata observation cache, not a replacement event inbox or a lossless audit log. Repeated identical SDK event metadata is deduplicated; the plugin cannot identify a newer occurrence with identical metadata because the SDK provides no separate occurrence ID.

## v19 受控宿主接入（0.1.1）

实际工具：`wait_file_change + 既有 host_events`，另有 `backend_status`。

既有事件适配器与条件检查器继续承接 Automation；新增有限时单文件监听并按内容摘要去重，完成/超时/取消回收监听。未建立隐藏常驻目录监听或生产外部通知。

安装、启用、当前摘要授信、文件根授权、网络授权与依赖就绪分别判断。新增能力不会继承旧摘要权限。`controlledBackend` 仅接受与当前发行版审查字节完全一致的包；旧宿主会明确拒绝不支持的字段。停用/撤权即时停止后续执行，升级或回退均需现有宿主流程核对摘要。

验证入口：仓库 `node --test test/v19-node-backends.test.mjs`（真实隔离宿主+真实后端；模型决策为 fixture，外部账户不使用生产凭据）。
