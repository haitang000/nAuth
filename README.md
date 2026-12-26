# nAuth

[![CI](https://github.com/haitang000/nAuth/actions/workflows/ci.yml/badge.svg)](https://github.com/haitang000/nAuth/actions/workflows/ci.yml)

Bukkit 系列网页登录插件，支持单服和代理网络的独立登录服。玩家可扫描手持地图上的二维码，或点击私聊链接打开验证网页。完成验证后可自动跳到大厅或游戏服。无需客户端模组。

## 安装与本机试用

1. 在 Minecraft 服务端所在机器安装 **Node.js 24**，确认启动 Minecraft 的系统用户可以运行 `node --version`。若使用面板或容器，请在同一容器内提供 Node.js 和启动子进程的权限。Java 版本按游戏服务端要求选择。
2. 停服，把 `build/libs/nAuth-1.7.3.jar` 放到服务端 `plugins/`。先在测试服停用其他登录插件，避免重复拦截。启动一次，插件会生成 `plugins/nAuth/config.yml` 并启动本地 Node.js 子进程。无需 npm install、独立 nCaptcha 服务、SQLite 驱动或云端密钥。
3. 看到控制台提示“验证网页已就绪”后，用同一台电脑上的 Minecraft 客户端连接 `127.0.0.1`，点击聊天栏的登录链接。确认页面上的玩家名，首次注册时设置并确认密码，点击“注册并登录”。以后输入密码后点击“登录”。**默认 127.0.0.1 仅供同机测试。远程玩家需要下方的公网配置。**
4. 已记住账号的浏览器会显示玩家名，点击“确认登录”即可开始验证，也可切换到“使用密码登录”。验证通过后自动提交并显示像素加载动画，收到服务器放行确认后显示成功。公共电脑请取消“记住我”。浏览器刷新后请在游戏中用 `/nauth` 重新打开链接。

首次注册在通过人机验证且游戏主线程确认连接仍有效后写入 SQLite。用户名取自服务端的玩家名，按 UUID 识别账号，玩家名忽略大小写查重。同一 UUID 改名后，成功验证会更新玩家名。注册和修改密码时要求 10–128 位，请使用独立密码。

已有 nAuth 账号可继续使用 1–9 位的旧密码。密码和人机验证都通过后，网页会单独提示修改密码。选择“修改并登录”会更新密码并撤销旧的免密凭据，当前浏览器按本次“记住我”的选择重新授权。选择“稍后修改，直接登录”会保留原密码，下次手动输入短密码时再次提醒。两种操作均沿用本次验证和原倒计时。免密登录保持原流程。

**从 1.0 升级前请停服备份整个 `plugins/nAuth/`。** 1.1 首次启动会自动迁移 SQLite，移除原先自选的用户名，保留 UUID、玩家名、密码和免密设备。旧版程序需要配套的旧备份才能回滚。

## 旧服升级与登录保护

1. 停服并备份整个 `plugins/nAuth/`，替换 JAR 后重启。旧配置可沿用，保留原账号、UUID、密码和有效免密设备。SQLite 会自动增加密码失败记录表，无需手动执行 SQL。使用 Velocity 时建议同步升级两端。
2. 旧配置默认允许首次注册。迁移期间若只允许现有账号进服，可在登录服 `config.yml` 顶层设置 `allow-registration: false` 后重启。此时已注册玩家仍能登录、改密和使用管理员重置码，新玩家无法注册。空数据库首次部署时请保留 `true`。
3. **升级前核对反代和指令。** 若配置了 `trusted-proxies`，确保反代会覆盖并传递 `X-Forwarded-For`。登录前 Velocity 仅允许玩家执行 `/nauth`，需要先执行其他指令的插件应调整到登录后。

登录与主动改密共用密码错误记录。通过人机验证后，连续输错密码 5 次开始冷却 15 秒，之后每次输错等待时间翻倍，最多 5 分钟。重连、改用其他设备或重启不会清除记录。15 分钟未输错则重新计数。密码登录成功、修改密码或管理员重置会清除记录。有效的免密设备仍可配合人机验证登录。冷却和单条链接的验证次数分别计算，若页面提示重新连接或获取链接，请等冷却结束后再操作。设计参考 [OWASP 登录限流建议](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html#login-throttling)。

在 Linux 等系统上，新建数据库及相关文件默认仅服务端用户可读写。旧文件的权限不会自动修改，请一并检查备份目录和日志的访问权限。

## 切换 nCaptcha 验证方式

在登录服的 `plugins/nAuth/config.yml` 顶层设置 `captcha-mode`，保存并重启登录服。注册、密码登录、免密登录、主动改密和重置密码均在提交时验证。页面打开时不发题，表单检查通过后才启动 nCaptcha。按 Esc 取消时会保留输入，可再次点击提交按钮重试。

| 配置 | 玩家操作 |
| --- | --- |
| `captcha-mode: 'click'`（默认） | 点击表单提交按钮即可验证，也可聚焦按钮后按回车或空格。在密码输入框按回车会先聚焦提交按钮。 |
| `captcha-mode: 'strict'` | 提交时弹出一轮图片回正。也接受 `normal` 和 `image`。 |
| `captcha-mode: 'puzzle'` | 提交时弹出一轮滑块拼图，将拼图块拖到缺口。与图片回正共用题库配置。 |

旧配置缺少该项时默认使用 `click`，无需重新生成配置或迁移账号。若希望继续使用原有私有题库，请在升级前加入 `captcha-mode: 'strict'`。单击模式不读取题库。模式拼写错误会阻止验证服务启动，请按控制台提示更正后重启。

## 登录后修改密码

1. 登录后在游戏中输入 `/nauth changepassword`，点击私聊中的“点击修改密码”。**不要在命令或聊天栏里输入密码。**
2. 核对网页上的玩家名，输入旧密码、新密码并确认新密码。新密码须为 10–128 位，且与旧密码不同。即使浏览器记住了账号，也必须输入旧密码。
3. 点击“保存新密码”完成一轮 nCaptcha。验证通过后自动保存，撤销所有浏览器的免密凭据。玩家继续在线，下一次登录需使用新密码。

链接有效期沿用 `timeout-seconds`，只能使用一次。重新获取链接会使先前的改密链接失效。中途退出网页不会踢出游戏。若在登录服发起改密时正在等待自动跨服，插件会取消待发送的跨服请求，之后可执行 `/nauth retry`。离开登录服后需重新获取链接。

单服和登录服无需额外配置。**要在 Velocity 大厅或其他子服使用这条命令**，请将两端更新到相同版本，在代理的 `plugins/nauth-velocity/config.properties` 中填写与登录服相同的 `public-url`，保存后重启代理。示例如下。

```properties
auth-server=auth
public-url=https://login.example.com
```

代理需要能访问该地址。使用反向代理时，请向 nAuth 转发 `POST /api/proxy-password` 和 `Authorization` 请求头，避免记录请求头、正文和响应。生产环境使用 HTTPS。代理仅在已验证的连接上申请改密链接，断线时通知登录服撤销。代理断线通知无法送达时，已签发链接会在原期限内失效。连续在线超过 24 小时或登录服重启后，须重新连接以恢复跨服改密能力。此设置留空时，仅能在安装了 Bukkit 版 nAuth 的服务器上使用命令。

## 管理员重置密码

1. 先通过可信渠道核实玩家身份，确认账号的玩家名或完整 UUID。在登录服控制台执行 `nauth resetpassword Steve`，或由已登录且有 `nauth.resetpassword` 权限的管理员在登录服执行 `/nauth resetpassword Steve`。默认 OP 拥有该权限。支持离线玩家，玩家名忽略大小写。管理员忘记自己的密码时请用控制台重置。
2. 将命令返回的一次性重置码私下交给玩家。**重置码有效期为 15 分钟，重新签发会立即作废前一个码。** 控制台输出和客户端聊天记录可能保留重置码，请限制日志访问，不要公开转发。
3. 玩家重新进服，点击登录链接或扫描地图二维码，在网页输入重置码，设置并确认 10–128 位的新密码。通过一轮 nCaptcha 后自动登录。若网页倒计时结束，重置码仍有效时可以重新进服继续。

签发后保留账号和 UUID 绑定，立即作废旧密码、所有浏览器免密凭据、旧登录链接及跨服改密授权。码过期后旧密码不会恢复，请重新签发。登录服会断开该玩家的连接。若玩家已在其他子服，重置不会断开现有代理连接，怀疑账号被盗时请同时在代理端将其踢下线。

## 用手机扫描登录地图

默认开启，旧配置同样生效。请先按下方公网部署说明配置手机可访问的 HTTPS 地址。手机上的 `127.0.0.1` 指向手机本身，只用本机调试地址时请在电脑上点击聊天链接。

```yaml
public-url: 'https://login.example.com'
match-player-ip: true
qr-map:
  enabled: true
```

- 玩家进入验证点后会低头手持地图。用手机相机扫码，确认玩家名，按网页提示完成验证。电脑和手机的出口 IP 需一致，建议连接同一 Wi-Fi。若移动网络、代理或 IPv4/IPv6 差异导致校验失败，可在游戏电脑上点击链接。免密凭据保存在完成验证的浏览器中。
- 扫码和聊天链接对应同一条一次性会话，仍需通过 nCaptcha。验证结束、超时或断线后链接失效。**请勿分享二维码、截图或直播验证画面。**
- 地图固定为 128×128 像素，使用本地 [Nayuki QR Code 生成器](https://www.nayuki.io/page/qr-code-generator-library)和至少 M 级纠错。每格至少 2 像素，按整数倍绘制，四周保留[至少四格白边](https://www.qrcode.com/en/howto/code.html)。完整链接最多 180 个 UTF-8 字节，超长时仅提供聊天链接。建议使用短域名。
- 登录服复用一张锁定地图，按查看者分别绘制。地图物品不含登录链接。`plugins/nAuth/qr-map.yml` 记录地图编号和世界信息，备份或迁移时请与世界一起保留。
- 主副手物品暂放在背包空位，空间不足时可单手持图。所有位置都满时保留原物品并提示使用聊天链接。验证结束时回收地图并恢复双手。若其他插件已改动对应位置，原物品会留在背包里。异常停服后重连会清理残留的验证地图。
- 设置 `qr-map.enabled: false` 并重启登录服可关闭地图。代理端无需单独设置。

## 设置游戏内验证点

默认在主世界出生点水平 8 格范围内选择一个安全落脚点，不修改地形。**推荐用 OP 登录后，站在准备好的石头平台上执行 `/nauth setspawn`**，将该位置保存为固定验证点。新连接立即使用新位置，已在验证的玩家继续留在原验证点。

也可以在 `plugins/nAuth/config.yml` 里手动指定，保存后重启。旧版配置可直接补上下面这段。世界必须已经加载，`y` 是玩家脚部坐标。例如脚下石头在 Y=64，验证点就填 65。世界名留空时恢复自动选点。

```yaml
waiting-point:
  world: 'world'
  x: 0
  y: 65
  z: 0
```

- 选择世界边界内的完整方块，推荐石头、玻璃或木板，正上方保留两格空气。插件用保守的材质列表检查地面，半砖、楼梯、地毯、雪层和水均不可用。建议保护该位置，避免其他玩家在验证期间拆改。固定点失效或自动选点失败时将拒绝本次登录，修复配置或地面后可重新连接。
- 登录时会离开载具，传送到方块中心，施加失明效果，临时将步行和飞行速度设为零，并拦截位移、击退和外部传送。允许转头。等待中的玩家彼此隐藏。插件不循环传送玩家，也不改动服务端的数据包速率限制。Bukkit 本身仍会对[被取消的移动事件](https://hub.spigotmc.org/javadocs/bukkit/org/bukkit/event/player/PlayerMoveEvent.html)进行位置纠正。
- 完成验证后恢复原位置、朝向、步行和飞行速度、碰撞设置及原有失明效果。中途断线、超时或验证服务退出时也会清理临时状态。验证前的返回位置随 Bukkit 玩家数据保存，若断线时无法传回，重连后继续使用原记录。原世界需保持加载，传送限制插件应允许 nAuth 的两次传送。

## 登录后跳转到其他服务器

在代理网络中，把 Bukkit 版 nAuth 安装在登录服上。玩家经代理进入登录服，网页验证成功后，nAuth 先恢复玩家状态，再通过 [BungeeCord 插件消息通道](https://docs.papermc.io/paper/dev/plugin-messaging/#bungeecord-channel)发送 `Connect` 请求。自动跳转支持 Velocity、BungeeCord 和实现同一协议的代理。单独开启跳转无法阻止未登录玩家切服，Velocity 请同时安装下面的配套插件。

在登录服的 `plugins/nAuth/config.yml` 中加入或修改下面这段，保存后重启。默认关闭，旧配置也会维持单服行为。

```yaml
transfer:
  enabled: true
  target: 'lobby'
  delay-ticks: 10
```

- `target` 填代理中注册的目标服名称，区分大小写。请替换为自己的名称，勿填 IP、端口或登录服自身。目标服不需要重复安装 nAuth。
- `delay-ticks` 可设为 0–200，默认在验证成功后等 10 tick，正常约半秒。玩家断线后会取消待发送的请求。
- 网页成功表示登录服已通过验证。若发送后约 5 秒仍在登录服，聊天栏会提示输入 `/nauth retry`。重试只连接配置的目标，无法由玩家指定其他服务器。

### Velocity 登录限制

1. 登录服安装 `nAuth-1.7.3.jar`，Velocity 的 `plugins/` 目录安装 `nAuth-Velocity-1.7.3.jar`。其他子服无需安装。代理插件使用 Velocity 3.4.0 API，只需运行代理所需的 Java 环境。
2. 首次启动代理会生成 `plugins/nauth-velocity/config.properties`。默认 `auth-server=auth`，将其改为代理中注册的登录服名称。保存后重启代理，确认日志显示 nAuth 已启用并核对登录服名称。登录服未注册或配置读取失败时，插件会拒绝新玩家登录。
3. 使用 [Velocity 玩家信息转发](https://docs.papermc.io/velocity/player-information-forwarding/)保证登录服收到与代理一致的 UUID 和真实玩家地址。按 [Velocity 后端安全指南](https://docs.papermc.io/velocity/security/)限制后端端口只接受可信代理。直连后端的玩家不会经过代理检查。

合并下列设置到现有 `velocity.toml` 对应区段，避免重复声明表。示例假设登录服和大厅与代理在同一台机器。其他代理需支持 BungeeCord 的 `Connect` 子通道。

```toml
[servers]
auth = "127.0.0.1:25566"
lobby = "127.0.0.1:25567"
try = ["auth"]

[advanced]
bungee-plugin-message-channel = true
```

未登录时，代理将首次连接指向登录服，仅允许不带参数的 `/nauth` 转发至登录服。其他玩家指令（包括 `/server` 和其他代理插件的命令）都会被拦截。连接前还会检查其他插件改写后的实际目标。此时禁止跳往其他子服或外部地址，被登录服踢出时直接断开。登录服不可用时不会放行到大厅。验证通过后，玩家可按原权限切服。断开代理或重新进入登录服时需要重新验证。

代理为每次登录服连接生成随机挑战。登录服仅在网页验证成功且玩家状态已恢复后，才通过 [插件消息通道](https://docs.papermc.io/velocity/dev/plugin-messaging/) `nauth:session` 回复。代理只接受来自当前登录服连接且与本次挑战匹配的回复。客户端消息、其他后端消息和 `Connect` 请求均不能授予登录状态。请仅安装可信代理和登录服插件。

即使关闭 `transfer.enabled`，代理限制也会生效。需要自动跳转时再开启 `transfer` 和 `bungee-plugin-message-channel`。若网页成功但仍被限制，请核对两端插件版本、登录服名称、UUID 转发和自定义通道是否被过滤。旧版登录服无法回复挑战。

## 公网部署

使用独立域名，将 DNS 指向反代服务器，准备有效 HTTPS 证书。下面假设反代与游戏服务端在同一台机器，玩家直连该反代。修改 `plugins/nAuth/config.yml` 后重启 Minecraft 服务端。

```yaml
public-url: 'https://login.example.com'
bind-host: '127.0.0.1'
port: 8790
node: 'node'
trusted-proxies: ['127.0.0.1']
allow-registration: true
match-player-ip: true
timeout-seconds: 180
remember-days: 30
captcha-mode: 'click'
private-puzzles: ''
```

- `public-url` 填浏览器实际访问的 HTTPS 来源，使用小写域名，不带子路径、查询参数或片段。需要非标准端口时在域名后带上端口。网页、验证码及 API 共用此来源。
- `node` 可填写绝对路径，如 `'C:\Program Files\nodejs\node.exe'` 或 `'/usr/bin/node'`。无需增加命令行参数。
- `trusted-proxies` 仅列出直接连接 nAuth 的可信反代 IP。保持 8790 仅限反代访问，公网只开放 HTTPS 与游戏端口。代理必须覆盖访客自带的 X-Forwarded-For。来自可信代理的验证请求缺少有效的访客地址时返回 403。如另有 CDN，先在反代安全地还原客户端地址。
- `match-player-ip` 默认开启，游戏和网页必须来自同一地址。Velocity/BungeeCord 需正确转发玩家地址和 UUID，防火墙应禁止绕过代理直连后端。双栈网络可能让游戏走 IPv4、网页走 IPv6。确需跨网络验证时可设为 false，此时更需防范转发登录链接诱导他人放行。nCaptcha 始终绑定浏览器 IP。
- `timeout-seconds` 支持 30–900 秒。`remember-days` 支持 1–365 天，每次成功选择记住设备后更新期限，每个账号最多保留 10 个设备凭据。
- 图片模式下，`private-puzzles` 留空时使用 nCaptcha 自带的 10 张演示题图。正式服使用图片模式时建议填写 `'private-puzzles'` 并在 `plugins/nAuth/private-puzzles/` 放置至少 32 张内容不同的私有 PNG，建议 256×256，有明确上下方向。也可填写绝对目录。不要放进公开站点或 runtime 目录。指定私有题库后若不满足检查，图片模式会拒绝启动。

Nginx 示例，替换域名和证书路径。反代须保留 Host，禁止缓存接口响应或记录请求正文。

```nginx
server {
    listen 443 ssl;
    server_name login.example.com;
    ssl_certificate     /etc/letsencrypt/live/login.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/login.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8790;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_cache off;
    }
}
```

## 操作与维护

| 命令 | 行为 |
| --- | --- |
| 玩家 `/nauth` | 重新显示当前连接的链接，不延长有效期 |
| 已验证玩家 `/nauth changepassword` | 获取一次性网页改密链接，要求旧密码和独立的人机验证 |
| 已验证玩家 `/nauth forget` | 撤销该账号全部浏览器的免密凭据，当前连接继续有效 |
| 已验证玩家 `/nauth retry` | 跨服开启时重新请求连接配置的目标服 |
| 已验证管理员 `/nauth setspawn` | 设定固定验证点，需要 `nauth.setspawn` 权限，默认 OP 拥有 |
| 登录服管理员或控制台 `/nauth resetpassword <玩家名或 UUID>` | 签发一次性重置码，需要 `nauth.resetpassword` 权限，默认 OP 拥有 |
| 登录服管理员或控制台 `/nauth rayid <RayID>` | 查询报错时间、接口、HTTP 状态和原因，需要 `nauth.rayid` 权限，默认 OP 拥有 |
| 控制台 `nauth` | 显示服务状态和等待验证人数 |

- 待验证玩家会受到 Bukkit 事件限制，覆盖移动、传送、聊天、命令、补全、背包、方块、桶、书台、告示牌、实体交互和伤害等。验证成功后刷新可用命令。其他插件的登录奖励、自定义数据包或直接执行的操作仍需单独检查。支持普通 Bukkit/Spigot/Paper 服务端，不支持 Folia 和多台登录服共享会话。
- **离线服首次绑定有抢注风险。** 人机验证不能证明玩家拥有某个正版角色。已有离线服上线前应限制首批进服名单并核验原玩家，尤其是管理员。不要直接沿用未核验的离线 OP 权限。切换在线模式或代理 UUID 规则前请先规划数据迁移。忘记密码请联系管理员重置。
- 数据位于 `plugins/nAuth/nauth.sqlite`。备份前正常停服，备份整个数据目录并限制读取权限。SQLite 使用 WAL，勿在运行中仅复制主文件。升级前备份，替换 JAR 后重启，`runtime/` 内容由插件重写。请勿热重载。
- 插件启动失败或验证进程退出时会拒绝新登录。若日志提示进程退出，检查 Node.js 版本、端口占用、数据目录权限、私有题库和配置，再重启。请确认插件本身在插件列表中已启用，卸载或禁用插件后它无法保护服务器。
- 游戏和 Node.js 通过子进程标准输入输出通信。登录链接使用一次性随机片段，页面读取后清除。不要转发链接、公开客户端日志或保存请求正文。设备凭据为随机 HttpOnly、SameSite=Strict Cookie，HTTPS 下启用 Secure，SQLite 仅存摘要。密码使用独立盐和 scrypt，参数为 N=65536、r=8、p=2，参考 [OWASP 密码存储指南](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#scrypt)。
- 内置 [nCaptcha 0.2.0（4f64f8e）](https://github.com/haitang000/nCaptcha/commit/4f64f8ee91ca2859a42234acd9a3cba32b8e69ac) 运行文件，位于 `web/ncaptcha/`，保留 [Apache 2.0 许可](web/ncaptcha/LICENSE)。三种模式均启用服务端意图绑定并关闭外部 IP 信誉查询。每次认证都要用新令牌。题目与会话状态保存在进程内存中，重启失效。登录失败达到 5 次需重连，账号和来源另有限流。

## 用 RayID 排查网页报错

登录、注册、改密或人机验证报错后，玩家可点击「复制」把 16 位 RayID 发给服主。图片验证失败后，编号会保留在弹窗里，直到下一次操作。只需提供编号，无需发送密码、重置码、二维码或登录链接。

在接收这次验证请求的 **Bukkit 登录服** 上，已登录且有 `nauth.rayid` 权限的管理员可执行 `/nauth rayid 32a1ef004c72b891`。控制台输入 `nauth rayid 32a1ef004c72b891`。请将示例替换为玩家提供的 16 位十六进制编号，字母不区分大小写。

查询结果只发给执行者，包含服务器本地时间和时区、请求路径、HTTP 状态及中文原因。例如 `/captcha/v1/verify` 返回 403 且原因为 `BEHAVIOR_REJECTED`，表示单击验证未通过。浏览器本地报错通过 `/api/client-error` 上报预设类别，状态 200 表示已收到报告。

从 1.7.3 起，查询记录保存在登录服的 `nauth.sqlite`，重启后仍可查。保留最近 7 天内最新的 10,000 条，不保存玩家名、IP、密码或会话凭据。旧版本日志不会自动导入。查不到编号时，请核对登录服和发生时间，必要时在对应的服务器日志中搜索 `RayID=编号`。RayID 由 nAuth 生成，与反向代理的请求编号无关。

重新提交会清除旧编号。**密码或重置码输入错误、密码格式不符、两次密码不一致和密码错误冷却只显示提示，不分配 RayID，也不写入追踪日志。** 浏览器自带的必填项提示不会上报。网络中断、没有有效链接或诊断日志达到限流上限时，页面可能无法取得编号。

## 构建与验收

推送代码、创建或更新 PR 时会自动运行 [GitHub Actions](https://github.com/haitang000/nAuth/actions/workflows/ci.yml)，也可以在 Actions 页面手动运行。流程使用 JDK 21 和 Node.js 24，检查脚本语法、编译两个版本的 Spigot API 目标、执行网页测试并用 MockBukkit 加载打包后的插件。通过后可从该次运行的 Artifacts 下载 JAR、含文档和配置示例的 ZIP 以及 SHA256SUMS。产物保留 14 天。

使用 JDK 17 或 21、Node.js 24 和随仓库提供的 Gradle Wrapper。Windows 执行 `./gradlew.bat clean build`，Linux 执行 `sh gradlew clean build`。构建首次下载经 SHA-256 校验的 Spigot API。Bukkit 产物为 `build/libs/nAuth-1.7.3.jar`，Java 字节码目标为 8，[plugin.yml 的 api-version](https://docs.papermc.io/paper/dev/plugin-yml/#api-version) 为 1.14。代理产物为 `velocity/build/libs/nAuth-Velocity-1.7.3.jar`，字节码目标为 17。两端 JAR、配置示例和本说明一起打包为 `build/distributions/nAuth-1.7.3.zip`。

- 内置 nCaptcha 支持并行加载 PoW Worker 和 gzip 压缩，并保留[移动端点按和 RayID 补丁](patches/ncaptcha-nauth.patch)。如需重建，在上文指定的 nCaptcha 提交的干净副本中执行 `git apply <补丁绝对路径>`、`npm ci` 和 `npm run build`，将 `dist/` 下的脚本和样式以及 `src/http.js` 复制到本仓库 `web/ncaptcha/` 下的对应位置。更新脚本时同步修改 `web/public/index.html` 和 `web/app.mjs` 的资源版本路径。页底标识取自同一版本的 `src/client/logo.svg`。
- 可选移动端回归测试在本仓库执行 `npm install --no-save --no-package-lock playwright`、`npx playwright install chromium webkit` 和 `node --test test/mobile.mjs`。测试只检查浏览器生成的验证请求，模拟接口不签发令牌。
- 默认构建用 Spigot 1.14 编译，再以 26.4.1 API 交叉编译，执行 `node --test test/auth.test.mjs`。另做过 1.16.5、1.18.2、1.20.6、1.21.11 和 26.1.2 API 编译检查。
- `./gradlew.bat :velocity:test` 可单独运行代理事件测试，覆盖强制入口、命令和插件切服、踢出回退、外部转移、伪造消息、旧会话重放和错误配置。
- 可选 `./gradlew.bat smoke` 使用 JDK 21、MockBukkit 和 Paper 1.21.11 API 加载实际 JAR，需本机 8790 端口空闲。使用 ZXing 从模拟地图调色板像素解码，检查多玩家隔离、满背包、超时和物品恢复。另覆盖初版配置、暂停注册、未验证指令补全、乱序验证消息、管理员重置权限、离线签发、单服和代理模式下的命令拦截、位置和状态恢复、模拟放行、跨服消息格式、重试冷却和断线取消。
- 自动化测试覆盖单击、图片回正和滑块拼图的 nCaptcha 验证意图、PoW 发题和伪造令牌拒绝。成功流程在隔离测试中省略人工挑战，使用 nCaptcha 自身的令牌签发和消费逻辑。测试代码不进 JAR。API 编译与模拟测试无法代替真实客户端验收。
- 上线前用真实玩家检查首次绑定、同设备重连、换浏览器输错密码、撤销免密、离线旧链接、超时踢出以及游戏内权限。核对网页域名、IP 转发、单击能否通过、图片回正与滑块拼图是否正常和完成后能否移动。
