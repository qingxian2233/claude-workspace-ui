# Claude Workspace

一个供**单人自托管**使用的 Claude Code 网页工作台，包含结构化对话、终端、项目文件、设置、持久化会话以及隔离的代理出口。部署者在自己的容器中用自己的 Claude 订阅账号完成官方 OAuth 登录。每个工作容器只服务一个人；同一台服务器可以另加一个完全分开的工作容器给第二个人，各用各的订阅账号。不要共享订阅或凭据。

本项目与 Anthropic 无隶属或背书关系。Claude Code 和 Claude 是 Anthropic 的商标或产品名称。使用前请遵守 Anthropic 当前适用的产品条款。

## 出口链路

```text
Claude Code（network_mode: none）
  → HTTP_PROXY / HTTPS_PROXY 指向本机 127.0.0.1:18080
  → 容器内 Unix socket
  → 独立 WireGuard 出口容器
  → 仅允许到指定 VPS 的 WireGuard UDP 端点
  → 隧道内 VPS relay
  → VPS 上仅绑定回环地址的 HTTP CONNECT 代理
  → 目标站点
```

工作容器没有 Docker 网络接口，因此没有代理就无法联网。出口容器有独立防火墙，默认拒绝所有出站流量，只放行固定 VPS 的 WireGuard UDP 端点和隧道里的单一 relay 地址/端口；IPv6 关闭。VPS relay 只转发给其本机现有的 HTTP CONNECT 代理。仓库不包含你的 VPS 地址、WireGuard 私钥、代理凭据或生产配置。

这保留了“工作容器 → WireGuard → VPS relay → VPS 本地代理”的现有路径。部署需要你自己准备一个公网 VPS、WireGuard 对端和绑定在 VPS 回环地址上的 HTTP CONNECT 代理；本项目不会替你配置整台 VPS 的默认路由或覆盖已有代理服务。

## 部署

运行主工作区的机器需要 Linux、Docker Engine、Docker Compose v2、WireGuard 内核支持和 `bash`。先在 VPS 配好单 peer WireGuard 服务，并让 HTTP CONNECT 代理只监听 `127.0.0.1`。示例配置和 VPS relay 安装器在 [`deploy/vps/`](deploy/vps/README.md)。客户端配置只能包含一个 WireGuard peer 的 `/32` 隧道地址；安装器会拒绝默认路由、DNS、自定义脚本和非公网 IPv4 endpoint。

将客户端 WireGuard 配置保存到服务器上受限的本地路径，然后在本仓库目录执行：

```sh
./deploy.sh init /secure/path/wg0-client.conf
./deploy.sh up
./deploy.sh login
```

`init` 会将 WireGuard 配置复制到 Git 忽略的 `secrets/wg0.conf`，权限设为 `600`，并生成同样被忽略的 `.env`。Docker 构建上下文也通过 `.dockerignore` 排除这两个凭据文件。私钥不会写入镜像，也不会输出到终端。`up` 构建并启动出口、工作区和入口容器；出口健康检查必须先经 VPS 代理完成到 `api.anthropic.com:443` 的 CONNECT，工作区才会启动。

`login` 会在容器终端启动 Claude Code。按 CLI 显示的官方登录流程，用此实例所有者自己的订阅账号完成 OAuth。认证文件和历史保存在 Docker 卷中。首次网页访问密钥可用 `./deploy.sh key` 查看。

网页入口只绑定服务器的 `127.0.0.1:18160`。在你的电脑运行 SSH 本地转发：

```sh
ssh -N -L 18160:127.0.0.1:18160 your-user@your-server
```

然后打开 `http://127.0.0.1:18160/`，网页账号默认填 `owner`，访问密钥使用 `./deploy.sh key` 输出的值。不要把这个密钥发给其他人。

也可以用 Windows / macOS 客户端：界面文件放在用户自己的电脑上，只有接口和终端数据经过 SSH。运行 `npm run build:client` 生成 `dist/claude-workspace-client.zip`，解压后双击启动脚本，用法见包里的 [`说明.md`](client/说明.md)。更新 `public/` 后要重新打包。

常用操作：

```sh
./deploy.sh status
./deploy.sh logs
./deploy.sh verify
./deploy.sh down
```

`down` 不会删除工作区、Claude OAuth 配置或会话数据卷。文件栏可以在工作区内编辑、下载和导出项目文件。

## 出口验证与故障行为

```sh
./deploy.sh verify
```

验证脚本会确认工作容器仍处于 `network_mode: none`、绕过代理直连 Anthropic 主机失败、通过代理完成 HTTPS 握手，并确认出口容器的 OUTPUT 默认策略为 DROP。验证只发起 HTTPS 根路径请求，不发送模型推理请求。

WireGuard/VPS 代理不可用时，健康检查会失败，工作区不会启动；已启动的工作区的代理连接会报错并重试，但不会退回服务器直连。可查看 `./deploy.sh logs egress` 和 `./deploy.sh status`。整个工作流仅用于在部署者有权使用的网络出口和 Claude 账号上运行。

## NAS 同步（可选）

把 `/workspace/exchange` 里你选中的文件，经你确认后放进这台机器上的公用文件夹，每个网页账号一个子文件夹。AList 只要把这个文件夹加成“本机存储”就能显示。默认不启用。

```text
浏览器 → gateway ─┬→ 工作容器（network_mode: none，不变）
                  └→ nas-sync（没有网络）──写入──→ /mnt/nas/public/owner ──→ AList 显示
        /workspace/exchange ┄┄ 只读共享 ┄┄┘
```

1. 准备公用文件夹（例如 `/mnt/nas/public`），并确认硬盘已经挂上。
2. 在服务器上运行：

   ```sh
   sudo ./deploy.sh nas-init /mnt/nas/public
   ./deploy.sh up
   ./deploy.sh verify
   ```

   它会建好 `/mnt/nas/public/<账号名>`，并放一个标记文件 `.claude-sync-target`。以后找不到这个标记（例如硬盘没挂上）就什么都不写。文件夹确实要放在系统盘时加 `--system-disk`。
3. 在 AList 里添加“本机存储”，根文件夹填 `/mnt/nas/public`。AList 自己也在容器里时，先把这个文件夹挂进去。不想显示标记和历史文件夹，就关掉这个存储的“显示隐藏文件”。
4. 让 Claude 把成果保存到 `/workspace/exchange`。一轮对话完成或被你停止后，文件栏的 NAS 按钮会出现圆点。打开窗口，勾选文件，点“确认并同步”。

- 硬盘要支持硬链接（ext4、XFS、Btrfs、APFS、NTFS）。exFAT、FAT32 和部分网络共享会被拒绝，因为没法保证不覆盖别人的文件。
- 有对话正在运行时不能开始新的同步，等它完成或停止后再点。终端会话没有这种信号，请自己确认文件已经写完。
- 同步成功的文件默认从 `exchange` 移到暂存区 `exchange/.synced`；取消勾选“同步成功后从 exchange 里移走”就会留在原处。
- **暂存区不会自动删除。** 同步窗口底部列出暂存的文件和占用空间，可以恢复。这里没有删除按钮，因为 Claude 随时可能正在写其中的文件。要腾空间：先停下所有对话和终端里的程序，在文件栏删除 `exchange/.synced`，确认无误后清空回收站。
- **从 NAS 取资料。** 先用 AList 把资料传到自己的 NAS 文件夹，再打开同步窗口的“从 NAS 取”，勾选后点“取到工作区”。资料复制到 `/workspace/inbox`，Claude 只能读；要修改就让它复制到别处。NAS 上的原件不会动。副本占用的空间在同一个窗口里移除。
- 同一个文件改过再同步，会显示“将更新”。旧版移到该账号文件夹里的 `.history`，不会自动清理。
- 目标位置上别人放的或改过的同名文件会报告冲突，不会覆盖。
- 谁能在 AList 里看到这些文件，由 AList 决定。停用 `guest`，给每个人建一个账号，基本路径设为自己的子文件夹，只给读取权限。带“角色”的新版 AList 要在角色里限制路径。
- 两份文件在同一台机器上，这不是备份。

**NAS 在另一台机器上：改用 WebDAV**

1. 在那台机器的 AList 里新建**低权限账号**，不要用管理员账号。把它的根目录限制在同步用的文件夹，只给 WebDAV 读取、WebDAV 管理、创建目录或上传、重命名、删除权限。
2. 运行 `./deploy.sh nas-init https://nas.example.com:5245/dav 192.168.1.5`（`/dav` 是 AList 默认的 WebDAV 路径，后面是 NAS 自己的 IPv4），再 `./deploy.sh up`。它会生成 `secrets/nas-cred-key`（加密密钥，不会显示）和空的 `secrets/nas-ca.pem`；用自签证书或私有 CA 时，把 CA 的 PEM 写进后者。目录默认是 `/claude-workspace/<账号名>`，可用 `--remote-dir` 指定。
3. 打开网页的“设置 → NAS 同步”，填写账号和密码并测试连接。

这种方式不做“更新”：NAS 上有同名但内容不同的文件时一律报告冲突。两种方式只能启用一种，再次运行 `nas-init` 就会切换。

**域名有多个 IP 或套了 Cloudflare**

地址只在 `nas-init` 时确定一次，之后固定，不会跟着 DNS 变。

- 优先写 NAS 自己的地址：局域网、WireGuard/Tailscale，或关闭 Cloudflare 代理（灰云）的记录。域名照常写在 URL 里，证书按域名校验。
- 域名解析出多个 IP 时，`nas-init` 会拒绝并列出它们。确认都属于你的 NAS 后加 `--pin-all`，或自己写成 `10.0.0.8,10.0.0.9`。
- 域名套了 Cloudflare 代理（橙云）时默认拒绝。那些 IP 由所有 Cloudflare 客户共用，防火墙无法只放行你的 NAS；NAS 密码和文件也会经 Cloudflare 解密。接受这些限制时加 `--cloudflare`，单个文件上限会设为 95 MB。
- `./deploy.sh nas-check` 对比固定的地址和当前 DNS，只报告，不改动。地址确实换了，就用原来的参数重新运行 `nas-init` 再 `up`，已保存的凭据不受影响。

**两个人各用各的**

```sh
./deploy.sh add-account friend 18161
./deploy.sh up
./deploy.sh key 2      # 第二个人的网页密钥
./deploy.sh login 2    # 第二个人登录自己的 Claude 账号
```

第二个人有自己的工作容器、文件、Claude 登录、网页端口和密钥，同步到公用文件夹里的 `friend` 子文件夹（WebDAV 方式是 `/claude-workspace/friend`，并在自己的设置页填写自己的 AList 账号）。两人只共用代理出口。同一个浏览器不能同时登录两个账号，因为两个端口共用 cookie。

隐藏文件、符号链接和超限文件不会同步。安全边界、已知限制和密钥备份见 [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md#nas-sync-optional)。

## 本地预览和开发

Node.js 18 或更高版本可启动不访问 Claude 或外部网络的模拟预览：

```sh
npm start
npm run check
npm run test:unit
npm run test:server
npm run test:history # 长对话分页（假 Claude CLI，不访问模型）
npm run test:nas     # 全链路，使用临时文件夹和本地假 WebDAV
npm run test:linux   # 在 Linux 容器里跑以上全部
npm run test:docker  # 启动真实容器，核对网络、挂载、权限和同步；加 -- all 也测 WebDAV
```

先运行 `npm ci`，并装好 `tmux`、`openssl` 和 `python3`（macOS：`brew install tmux`）。同步服务只在 Linux 上运行；在 Mac 上可以直接跑测试，但路径核对用的是仅供开发的替代实现，少数依赖 Linux `/proc` 的用例会跳过，所以**以 `test:linux` 的结果为准**。`test:docker` 不需要 WireGuard、Claude 登录或真实 NAS；它用自己的容器名、镜像标签、卷和端口（18960、18961），可以在已有部署的机器上运行，但构建会占用 CPU、内存和磁盘。

构建镜像时连不上 Debian 软件源的话，可以换一个镜像站（要用 `http://`，软件包仍会校验签名）：`DEBIAN_MIRROR=http://mirrors.tuna.tsinghua.edu.cn npm run test:docker`。正式构建时把 `DEBIAN_MIRROR=…` 写进 `.env`。

模拟登录只接受演示数据，不要将模拟服务暴露到公网。生产依赖和网络边界见 [`compose.yaml`](compose.yaml)、[`Dockerfile`](Dockerfile)、[`Dockerfile.egress`](Dockerfile.egress) 及 [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)。

## 项目结构

- `public/`：网页工作台与终端组件。
- `backend/`：Unix socket HTTP/WebSocket API、Claude Code 对话桥接与文件操作。
- `nas-sync/`：可选的 NAS 同步服务，独立容器，没有第三方依赖。
- `deploy/`：代理中继、健康检查、WireGuard 启动器和 VPS relay。
- `preview/`：仅本地使用的模拟服务。
- `tests/`：后端、文件操作、设置和会话并发回归测试。
- `docs/`：部署、隐私审查和 API 约定。

## 许可证

应用代码采用 Apache-2.0，见 [`LICENSE`](LICENSE)。xterm 组件及 Node 运行依赖的第三方许可见 [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md)。Claude Code CLI 在镜像构建期间从其官方 npm 包安装；本仓库不分发其二进制文件。
