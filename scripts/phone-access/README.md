# 手机可信访问

这里是正式 Host 的手机入口说明和安全检查工具。它不依赖私人中转服务，不改变路由器或 Windows 防火墙，也不会自动安装根证书。

## 双击局域网连接向导

直接双击 `phone-wizard.cmd`。向导会：

1. 列出本机检测到的私有 IPv4 网卡，要求你明确选择一个地址，不会自动绑定或扩大到 `0.0.0.0`。
2. 用文件选择框选择服务器证书和私钥；私钥可以放在当前用户拥有的 C 盘或 E 盘私有目录中，但文件和父目录必须是普通文件/目录、真实所有者为当前用户，且 ACL 不向其他主体开放读取权限。向导不会复制、打印、改权限或装入发行包。
3. 在启动前检查证书 SAN 是否覆盖所选 IP、证书有效期、证书/私钥匹配和明文泄露边界。失败就停止，不会通过忽略证书错误继续。
4. 只在当前向导进程设置 LAN 配置，调用现有 `scripts/start.ps1`，不要求手填命令或修改 `.env`。启动前会显示手机 HTTPS 链接和电脑本机管理页。

证书通过后，手机仍需要由用户手动信任该证书或签发 CA；向导不安装证书、不修改 Windows/Android/iOS 信任存储。Host 子窗口就绪后向导会自动打开电脑管理页；按该子窗口的 `Ctrl+C` 关闭 Host，退出后双击 `open-loopback.cmd` 回到同机页面。没有实体手机时可以完成证书和协议检查，但不能据此报告手机麦克风或全双工通过。

如果使用 E 盘目录，先确认该目录的所有者是当前用户，并且 ACL 没有向 `Users`、`Authenticated Users`、`Everyone` 或其他账户开放读取；向导只检查并拒绝不安全目录，不会替你收紧权限。

当前正式仓库未内置可供手机使用的证书或私钥；课程、第三方测试和旧项目目录中的证书不属于本产品，不能直接选用。没有自有且未过期的证书时，请取消向导并使用 loopback；不要为了测试自动生成后再把测试根证书装进日常手机信任存储。

## 先用本机页面

双击 `open-loopback.cmd` 即可按默认安全模式启动 Host 并打开电脑本机页面。该启动器会显式清除 LAN TLS 选项并只绑定 `127.0.0.1`，电脑以外的设备不能访问；它是保留的离线替代路径，不是手机入口。

若 Host 已经由其他方式启动，也可以在电脑浏览器打开：

```text
http://127.0.0.1:4780/phone
```

页面打不开时，先确认 Host 终端仍在运行，再检查端口归属。不要为了“先连上”而关闭浏览器 TLS 校验、使用陌生代理或把 Host 绑定到 `0.0.0.0`。

## 局域网手机入口

局域网模式必须由配置显式开启，默认不会向外监听。集成入口应把下面的配置映射为 `createSecureEntry` 的同名选项；用户只需在启动命令或环境变量中填写路径，不需要改源码：

```text
LIGHTSPEAKER_PHONE_MODE=lan-https
LIGHTSPEAKER_BIND_HOST=192.168.1.20
LIGHTSPEAKER_PHONE_ORIGIN=https://192.168.1.20:4780
LIGHTSPEAKER_TLS_CERT=C:\Lightspeaker\phone-cert.pem
LIGHTSPEAKER_TLS_KEY=C:\Lightspeaker\phone-key.pem
# 可选：LIGHTSPEAKER_TLS_CA=C:\Lightspeaker\phone-ca.pem
```

`LIGHTSPEAKER_BIND_HOST` 必须是本机实际的私有局域网地址，不能是通配地址或公网地址。证书必须由用户自己持有，并且 SAN 覆盖手机实际输入的 IP/主机名；私钥只留在 Host 电脑。入口启动前会检查证书有效期、SAN、证书和私钥匹配关系以及 TLS 安全上下文，检查失败就不启动。

先在电脑上验证证书（只输出公开的 SHA-256 指纹、有效期和匹配结果，不输出私钥）：

```powershell
$node = '.\runtime\node\node.exe' # 便携包；仓库开发时也可使用受支持的 Node 24
& $node scripts/phone-access/check.mjs `
  --cert 'C:\Lightspeaker\phone-cert.pem' `
  --key 'C:\Lightspeaker\phone-key.pem' `
  --host 192.168.1.20
```

手机和电脑须处于同一受控私有网络。LAN HTTPS 手机服务使用配置的 `4780` 端口时，电脑批准页在独立的 `http://127.0.0.1:4781/manage`（实际端口以 Host 启动输出为准）；该管理 listener 只接受本机回环连接。手机只能提交配对请求、轮询自己的结果并使用已配对会话，不能从局域网远程批准另一台设备。配对链接由配置好的入口 origin 生成，不采用请求中的 `Host` 头。

## 手机首次设置

1. 在手机上直接输入 Host 输出的 `https://192.168.1.20:4780/phone`（以实际配置为准）。不要改成 `http://`，不要点击浏览器的“忽略证书错误”或继续访问。
2. 如果证书由自有局域网 CA 签发，把**公开的 CA 证书**通过 USB 或手机系统的文件传输方式交给手机。只安装你确认指纹与电脑检查结果一致的证书；绝不把私钥复制到手机。
3. Android 通常在“设置 → 安全和隐私 → 更多安全设置 → 从设备存储安装证书”中安装用户确认的 CA；不同厂商名称会变化，以本机“CA 证书”入口为准。iPhone/iPad 通常先打开收到的公开证书描述文件，再到“设置 → 已下载的描述文件”安装；若系统要求，在“设置 → 通用 → 关于本机 → 证书信任设置”中仅对自己确认的根证书开启完全信任。系统没有显示可核对的证书指纹时停止，不要绕过提示。
4. 刷新手机页面，确认地址栏仍为 HTTPS 且没有证书警告。首次使用需要允许浏览器访问麦克风；没有麦克风权限时保留文字和按钮控制，不把语音批准列为可用。
5. 手机提交设备名后，回到电脑本机管理页批准这一次请求。批准后手机得到短期可撤销会话；换手机、撤销设备或会话过期都要重新配对。配对码、会话令牌和 CSRF 值不应截图、粘贴到聊天或写进日志。

## 设备条件与真实验收边界

正式手机路径至少需要：一部有麦克风和扬声器（或带麦耳机）的真实手机、支持安全上下文的现代 Chrome/Safari 类浏览器、同一私有 Wi-Fi/有线网络、允许页面保持前台，以及可读取系统读屏和麦克风授权提示的操作条件。播放中插话、全双工收音、回声、锁屏恢复和现场网络要用实体手机分别记录；电脑本机页面、浏览器模拟和本脚本都不能代替实机证据。

没有可验证的自有证书或没有实体手机时，安全替代路径是：在电脑上使用 `open-loopback.cmd` 的本机页面完成文字/按钮控制，或先完成证书检查和离线配对协议测试；不得把“浏览器能打开页面”报告成手机语音通过。

## 接入契约（供 Host 集成）

`src/host/secure-entry.ts` 只负责入口边界：

```ts
const entry = createSecureEntry({
  mode: "loopback", // 默认；LAN 时显式改为 "lan-https"
  bindHost: "127.0.0.1",
  port: 4780,
  publicOrigin: "http://127.0.0.1:4780",
});

entry.assertRequest({
  remoteAddress: request.socket.remoteAddress,
  hostHeader: request.headers.host,
  originHeader: request.headers.origin,
  secFetchSite: request.headers["sec-fetch-site"],
  method: request.method,
  path: request.url,
});
```

LAN HTTPS 集成时使用 `entry.tlsOptions()` 创建手机 `https` listener；它只在 `lan-https` 下可用。Host 另起 `127.0.0.1:<phone-port+1>` 的 HTTP listener 服务 `/manage` 和本机配对管理 API，两者共享同一个 `PairingService`，但不共享 LAN Origin。对配对管理路由传入 `path` 或 `management: true`，模块会要求实际 socket 地址为回环地址，且不信任 `X-Forwarded-For`。响应使用 `entry.responseHeaders(origin)`，不能再发 `Access-Control-Allow-Origin: *`。手机配对链接使用 `entry.pairingOrigin()`，不要从 `Host` 头拼接。

## Foundation 打包清单

- 发行包包含 `phone-wizard.cmd`、`phone-wizard.ps1`、`check.mjs`、`open-loopback.cmd` 和本说明；这些文件不携带任何证书、私钥、配对码或用户路径。
- 重新生成便携包时，把上述五个文件加入 `PACKAGE-MANIFEST.json` 的来源/内容清单，并保持 `secretsCopied: false`；不要手工把当前测试副本或测试证书加入包。
- 向导通过当前进程环境调用现有 `scripts/start.ps1`；请保留 `LIGHTSPEAKER_PHONE_MODE`、`LIGHTSPEAKER_BIND_HOST`、`LIGHTSPEAKER_PHONE_ORIGIN`、`LIGHTSPEAKER_TLS_CERT` 和 `LIGHTSPEAKER_TLS_KEY` 的映射，不把路径写入默认配置或日志。
- 便携包没有 `start.ps1` 时，向导使用包内 `runtime/node/node.exe`、`scripts/run-host.cjs` 和 `dist/src/host/main.js`，不依赖全局 Node、npm 或旧仓库；不要删除这三项。
- 便携包向导不调用 `portable-launch.cjs start` 写入或覆盖 `config/user.json`：该命令负责持久首次设置，而向导的证书路径只应存在于当前进程。便携包验证仍通过同一包内 Node 和 `run-host.cjs` 完成。
- 不把用户选中的证书/私钥复制到仓库、`dist`、发行包或共享缓存；不要为方便手机访问自动安装 CA、关闭 TLS 校验、开启公网或修改防火墙。
- integration 启动输出应同时显示手机 HTTPS URL 与 `HostServer.managementOrigin + /manage`；同机回退继续由 `open-loopback.cmd` 提供。
