# E2B 云文档隔离验收与增量发布

本说明用于一次真实的“手机委托 → E2B Writer → 手机下载 DOCX”验收。静态检查、离线模拟、API 短测、真实手机和公网证据分开记录；截图或模型文字回执不能替代下载文件正文。

## 放行前提

- 外部 `.env` 只提供给本次进程，包含已获准的模型 key、`E2B_API_KEY`，以及本次批准的 prepared template；不复制、不打印、不写入包或证据。
- optional runtime 必须同时包含 `@e2b/desktop` 和 `e2b` 依赖。模板 ID、特殊路径和公网参数只能来自本机外部配置，不能写进通用脚本。
- 使用独立 Host、phone/management 端口和一次性配对；临时目录在操作者指定的 `cloud/<run-id>` 下，每轮独立。

## 真实手机流程

1. 运行 `检查公网手机.cmd -RequireE2b`。该命令只检查配置项名称、optional runtime 和公网配置，不启动 Host、SSH、浏览器或沙箱；缺 key、runtime、template 时明确失败。
2. 在获准时段运行 `启动公网手机.cmd -RequireE2b`，用管理页生成一次性地址，手机 Safari/Chrome 打开后完成配对。不要记录地址、token、IP 或二维码内容。
3. 在产品手机页面选择 `E2B` 起始环境并打开云文档选项，对照 `docs/demo-tasks.md` 第四条直接说自然材料。任务必须从手机页面创建，首命令语义为 `startBackend=e2b,cloudDocument=true`。
4. 模型在隔离云桌面打开 Writer、输入材料、观察并处理保存确认。不得由脚本代替模型填写正文；焦点不明时重新观察，不重放未知结果。
5. 点击手机页面提供的下载按钮取得 DOCX。优先使用产品当前任务的 `/api/phone/tasks/<taskId>/document`，需要元信息时使用 `/document/info`，以当次产品能力为准，不凭猜测调用其他服务。
6. 用下载字节解包 DOCX，读回 `word/document.xml` 的完整正文，核对标题、时间、地点、签到、讲解和耳机要点，记录字节数、解包和正文校验。只看截图或摘要不算通过。
7. 关闭并核对本次实例已回收；只操作本轮实例。内存交付状态只证明当前 Host 进程，不能声称重启后恢复，重启恢复另列未完成。

## 边界与增量发布

`-RequireE2b` 只是预检开关，不预热沙箱。缺失能力不静默改回 Edge；默认 `auto/edge/cua` 保持不变。每次短测遵守已批准的免费范围，并设置独立到期回收。

需要更新日常包时，先在独立快照运行 `check-isolated-node24.ps1`，再用 `publish-incremental-dist.ps1` 比较 dist 增删改。保留 `config`、`data`、`runtime`、`run`、`scripts` 和外部 env/SSH 文件，不在用户 Host 运行时发布。发布后只做静态 `检查光语者.cmd` 与 `检查公网手机.cmd -RequireE2b`，待单独放行后才跑一次真实手机短测。
