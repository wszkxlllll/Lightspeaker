# Lightspeaker V2 性能验收

`acceptance.mjs` 是独立的性能验收入口，只依赖已经构建的 `dist/` 正式模块。它有三条互相分开的测量线：

1. `executor`：正式 `BrowserExecutionPort` 启动隔离的无头 Microsoft Edge，在同一个合成页面和同一授权初态下，对比一个合法 `act` 批次与三个逐步合法 `act`。同时测量完整、定向和 focused `observe` 返回体体积。
2. `host`：正式 Host 监听随机 loopback 端口，手机协议走真实配对、任务和控制 HTTP 路径；模型端点是本机受控 Responses server，故意延迟响应，测量模型忙时的暂停和改口。受控响应只返回只读 `observe`/`finish`，不产生浏览器写入。
3. `agent`：正式 `src/agent/host-port.ts`（由 `src/host/default-services.ts` 装配）的 `HostAgentPort` 配合正式 Execution 和隔离 Edge，对照一次包含两个 draft 步骤的 `act` 与两次单步模型请求。两臂都在相同初态完成最终 DOM 字段核验，端到端计时不含人工等待。当前 `HostRuntime` 的生产路径仍单步化 `act`，因此脚本把生产 AgentPort 对照与 HostRuntime 时序分列，不把它误称为完整 HostRuntime 多步派发。

Host 时序先原样探测正式的 `/api/phone/tasks/new` → 首条 text 路由；当前构建该反例已通过，随后所有 Host 时序沿用同一路由。若以后探测退化，脚本会记录 receipt、pending id 和 Host store，并停止，不会静默替换成直接 text 路径。

默认不会访问上游真实 API、不会读取 `.env`、不会使用真人麦克风或已有 Edge profile，也不会发邮件或写外部业务。证据输出在：

```text
E:\Lightspeaker-Acceptance-20261219\performance\
```

## 运行

先构建正式模块：

```powershell
Set-Location E:\MyDocument\Lightspeaker
npm run build
```

只测隔离 Edge：

```powershell
& E:\DeskLatch\runtime\node\node-v24.22.3-win-x64\node.exe e2e\performance\acceptance.mjs --mode executor --iterations 3
```

测正式 Host/端口的受控模型忙场景：

```powershell
& E:\DeskLatch\runtime\node\node-v24.22.3-win-x64\node.exe e2e\performance\acceptance.mjs --mode host
```

只测正式 AgentLoop 的多步/逐步对照：

```powershell
& E:\DeskLatch\runtime\node\node-v24.22.3-win-x64\node.exe e2e\performance\acceptance.mjs --mode agent --iterations 3
```

默认 `--mode all --iterations 3` 会执行三条线并生成 JSON 与 Markdown 小结。`--iterations` 只增加描述性样本，不构成稳定节省的证明。脚本会把模型请求、响应体积、控制回执、token 计数和事件类型记入脱敏证据；不保存 prompt、密钥、截图、完整页面或音频。

## 测试

这些 Node 测试会实际启动隔离 Edge 和正式 Host；它们应在 Node 24、Edge 可执行文件和当前 `dist/` 构建存在时运行：

```powershell
& E:\DeskLatch\runtime\node\node-v24.22.3-win-x64\node.exe --test e2e\performance\acceptance.test.mjs
```

真实 Terra、真实手机全双工、合成音频、真人操作、可选流式只读预取和真实站点写入均不在本脚本的通过范围内，必须单独授权、保持相同初态与安全检查后再测。

第二轮 Host 证据还会原样复跑 `/api/phone/tasks/new` 后首条 text，以及 pause → `Task.resume` 的状态同步；前者若仍返回 `outcome_unknown` 会保留原始 receipt、pending id 与 store 缺失证据，正式计时不会静默切换成另一条路径。

改口 revision 口径按正式 Host store 与手机投影核对：首条委托 snapshot 为 `revision=0`，显式改口命令以 `0` 为基线，改口完成后的手机投影和 Host SQLite snapshot 均为 `revision=1`。验收测试同时断言这三个阶段，不再把旧的 `revision=2` 当作通过条件。

本轮审计并实测生产接线：`default-services.ts` 已注入 `readOnlyPreparation`。行为测试确认 SSE 合法只读候选会在 proposal 返回前调用 `Execution.prepareRead`；非流式不预查但执行结果一致，断流/改口取消均不派发。候选准备是否带来提速仍不从单次受控数据推导。

最近一次使用 Node 24.22.3、隔离 Edge 和本机受控 Responses server 的实跑结果为 6 项通过（metric helper、production wiring audit、production preparation behavior、executor、production AgentPort、Host 时序）；Host 反例中的 pause/speech/revision/resume 状态同步均通过。该结果只证明本机受控验收路径，不替代真实手机、真人语音或外部站点写入验收；源码或 Interaction generation 逻辑变更后应重新运行本测试。
