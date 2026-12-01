# Claude Workspace

一个供**单人自托管**使用的 Claude Code 网页工作台，包含结构化对话、终端、项目文件、设置、持久化会话以及隔离的代理出口。部署者在自己的容器中用自己的 Claude 订阅账号完成官方 OAuth 登录。每个实例只服务一个人；不要把它当作多人共享订阅或凭据的服务。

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

## 本地预览和开发

Node.js 18 或更高版本可启动不访问 Claude 或外部网络的模拟预览：

```sh
npm start
npm run check
npm run test:unit
```

模拟登录只接受演示数据，不要将模拟服务暴露到公网。生产依赖和网络边界见 [`compose.yaml`](compose.yaml)、[`Dockerfile`](Dockerfile)、[`Dockerfile.egress`](Dockerfile.egress) 及 [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)。

## 项目结构

- `public/`：网页工作台与终端组件。
- `backend/`：Unix socket HTTP/WebSocket API、Claude Code 对话桥接与文件操作。
- `deploy/`：代理中继、健康检查、WireGuard 启动器和 VPS relay。
- `preview/`：仅本地使用的模拟服务。
- `tests/`：后端、文件操作、设置和会话并发回归测试。
- `docs/`：部署、隐私审查和 API 约定。

## 许可证

应用代码采用 Apache-2.0，见 [`LICENSE`](LICENSE)。xterm 组件及 Node 运行依赖的第三方许可见 [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md)。Claude Code CLI 在镜像构建期间从其官方 npm 包安装；本仓库不分发其二进制文件。
