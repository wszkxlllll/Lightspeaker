# 公网手机反向入口

`public-phone.cmd` 只在用户明确点击时前台运行一条受限 SSH 反向隧道。手机 HTTPS/TLS 仍由已部署的服务器终止；展机只建立出站连接，`127.0.0.1:4780` 不直接暴露到公网。它不是通用 HTTP 代理，不建立 SOCKS/本地转发，也不把 SSH 私钥或 Host API 凭据写入参数以外的日志。服务器 Nginx 必须剥掉固定 `/lightspeaker-phone` 前缀后再转发 Host listener，不能把前缀原样送入 Host。

## 服务器侧约定

服务器需要把专用 HTTPS 入口（固定 `/lightspeaker-phone` 前缀）剥掉此前缀后反代到该 Host 的独立回环地址 `127.0.0.1:<RemotePort>`；`<RemotePort>` 不能与公网 TLS 端口或其他 Host 复用。运维会交付一把专用 SSH key、无交互账号和已经验证过的 `authorized_keys`/sshd 限制：只允许这一条 `-R 127.0.0.1:<RemotePort>:127.0.0.1:<LocalPort>`，禁止 shell、agent/X11、其他转发和代理。客户端不猜测或改写服务器 key 策略。TLS 反代不能记录配对 URL query、请求 body、cookie、音频或完整响应。

### 脱敏配置样例

下面的片段只说明字段和路径格式；`phone.example.invalid`、端口和相对路径都是占位值，不能把示例中的服务器、账号或路径当作生产凭据。私钥文件只由运维通过受保护的文件分发，配置中只保存路径。

样例中的 `backend: "cua"` 是显式覆盖示例；若要继承便携包 `config/user.json` 的后端选择，请删除 `backend` 字段。

```json
{
  "server": "phone.example.invalid",
  "user": "lightspeaker-phone",
  "remotePort": 18793,
  "localPort": 4780,
  "backend": "cua",
  "publicOrigin": "https://phone.example.invalid/lightspeaker-phone/",
  "identityFile": "config/public-phone-id_ed25519",
  "knownHostsFile": "config/public-phone-known-hosts",
  "envFile": "config/host.env"
}
```

现役 Nginx 配置由运维维护，下面只展示剥前缀和日志边界的脱敏形状；`18793` 必须替换成该展机专用的 `<RemotePort>`，不要把它当成可直接复制的公网配置：

```nginx
location ^~ /lightspeaker-phone/ {
    access_log off;
    proxy_pass http://127.0.0.1:18793/; # trailing slash strips /lightspeaker-phone/
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_buffering off;
    proxy_read_timeout 1h;
}
```

运维应在现役 443 TLS server 中保留这一固定 location，禁止把该路径原样转发给 Host；同时确认请求体、cookie、音频和配对查询不会进入其他 access/error 日志。SSH 账户只接受产品包产生的那一条回环反向连接，具体授权策略由运维按已核验服务器配置下发，不在用户手册中拼接或修改。

实配时请让运维确认以下关系：公网 TLS 在现役服务器的 443 终止，`/lightspeaker-phone/` 由现役 Nginx 剥掉固定前缀后只转发到本机 `127.0.0.1:<RemotePort>`，并保持该入口的 `access_log` 关闭；SSH 的 `<RemotePort>` 必须是这台展机专用且未被其他 Host 使用的服务器回环端口。`localPort` 是展机 Host 的手机 listener，管理 listener 使用 `localPort + 1`；两者均应在启动前空闲。`publicOrigin` 必须与 Nginx 的 HTTPS 主机和固定路径逐字一致，不能含查询、片段、凭据或额外路径。公网配置未填写 `backend` 时，入口继承 `config/user.json` 的 `edge/cua/e2b` 选择并在启动输出来源；只有 `public-phone.json` 显式填写 `backend` 才覆盖用户选择，启动器会明确打印该覆盖。选 `cua` 前必须完成当前窗口的单点授权，选 `e2b` 前必须在获准 `.env` 中提供 `E2B_API_KEY`。

部署完成后不要把私钥、known_hosts 内容、`.env` 内容、配对 URL 或手机 token 写入工单/日志。先用 `public-phone.cmd -CheckOnly` 做本机静态检查，再由运维在专用验收时段双击启动；如端口、证书、SSH 身份或现役反代任一项不匹配，保持停止并修正配置。

进行手机云文档短测时可显式使用 `public-phone.cmd -CheckOnly -RequireE2b`，再使用 `public-phone.cmd -RequireE2b` 启动。该开关只检查 optional runtime、外部 env 中 key/template 是否存在，不创建沙箱、不连接模型、不静默改用 Edge；手机页面仍需在每个新任务开始前选择 E2B，云文档下载由产品页面触发并按当次能力提供的任务文档路由完成。

## Host 侧准备

产品包内由运维预置 `config/public-phone.json`（格式见 [`public-phone.example.json`](./public-phone.example.json)），其中只保存服务器地址、端口、HTTPS 前缀、私钥路径和 known_hosts 路径，不保存私钥内容。用户双击 `public-phone.cmd` 即可：它会显式启动 `public-reverse` Host、等待本机管理页确认后以前台运行受限 SSH，并打开隔离的电脑管理页；管理页生成的链接才是给手机的入口。

```text
双击：scripts/public-phone/public-phone.cmd
检查而不启动：scripts/public-phone/public-phone.cmd -CheckOnly
停止本包 Host：scripts/public-phone/public-phone.cmd -Stop
```

首次排查可加 `-CheckOnly`，只验证本机便携 Node24、portable Host 配置、HTTPS origin、identity 和 known_hosts，不启动 Host、不连接服务器。公网入口默认继承 `config/user.json` 已选择的 `edge/cua/e2b` 后端；只有 `public-phone.json` 显式填写 `backend` 才覆盖，检查输出会显示来源。CUA 必须先通过“首次设置光语者.cmd”完成当前窗口授权，E2B 必须在获准 `.env` 中提供 `E2B_API_KEY`。不要使用 `StrictHostKeyChecking=no`、密码注入、`-D`、`-L` 或任意 `-R` 目标。隧道退出后手机应显示断线；不会自动补发旧批准，重新连接前先查看 Host 状态。

若本机 phone/management 端口已被任何进程占用，启动器会拒绝接管，不会停止未知进程；请在专属验收时段释放端口后重试。关闭当前 SSH 前台窗口（Ctrl+C）即关闭公网隧道，手机显示断线，不会强杀 Host 或浏览器。服务器的 TLS 端口（当前 443）与 `<RemotePort>` 是两个概念：前者是手机访问的 HTTPS 入口，后者是 TLS 终止后的服务器回环 upstream。启动器会拒绝缺少 known_hosts、非 HTTPS/不安全前缀、Host listener 未确认或 SSH 非零退出的情况，不忽略证书验证。
