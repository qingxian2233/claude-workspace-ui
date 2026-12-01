# Claude Workspace UI

一个面向 Claude Code 的自托管网页工作台界面，提供结构化对话、终端、项目文件、设置面板和响应式布局。仓库包含前端源码与本地模拟预览；**不包含可直接部署的生产后端或认证服务**。

## 功能

- 结构化对话：流式消息、工具调用卡片、权限确认、问题作答、历史恢复、断线续传和会话切换。
- 终端：浏览器内终端、快捷键、会话管理和终端交接界面。
- 项目文件：文件浏览、编辑、上传、下载、批量操作和导出界面。
- 设置：模型、权限、用量和工作区信息面板。
- 本地预览：用模拟数据浏览主要界面，不连接 Claude 服务或任何生产环境。

## 本地运行

需要 Node.js 18 或更高版本。仓库已包含终端组件的静态文件，因此预览不需要安装 npm 依赖：

```sh
npm start
```

浏览器打开 `http://127.0.0.1:18460/`。本地演示登录可使用 `owner` 或 `member`，密钥填写任意非空文字。它们是**仅供模拟器使用的示例身份**；模拟数据保存在浏览器运行时，刷新后会重置。

可直接打开以下演示画面：

- `/?view=login`
- `/?view=workspace`
- `/?view=terminal`
- `/?view=files`
- `/?view=chat`
- `/?view=chat-new`

如果端口被占用，可使用 `PORT=18462 npm start`。服务器仅监听 `127.0.0.1`。

检查 JavaScript 语法：

```sh
npm run check
```

## 生产集成

正式使用需要另行实现经过认证的同源 HTTP API、WebSocket 服务和 Claude Code 执行环境。简要接口约定见 [`docs/API-CONTRACT.md`](docs/API-CONTRACT.md)。预览服务的模拟登录不具备生产认证能力，**不要把本地模拟预览暴露到公网，也不要在模拟器里输入真实访问密钥或 Claude 凭据**。

远程浏览器入口仅在后端为已认证的 owner 角色显式返回该能力地址时显示。前端隐藏按钮只是界面行为；后端仍必须独立验证身份和授权。

## 项目结构

- `public/`：工作台页面、样式和浏览器端逻辑。
- `preview/`：仅本地使用的静态服务和模拟 API / 对话数据。
- `licenses/`：xterm.js 相关组件的上游许可证副本。
- `docs/`：集成接口、隐私审查范围和发布前检查。

## 许可证与商标

本项目采用 Apache License 2.0，详见 [`LICENSE`](LICENSE)。终端组件分别保留上游 MIT 许可证，详见 [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) 与 `licenses/`。

Claude Code 和 Claude 是 Anthropic 的商标或产品名称。本项目为独立社区项目，与 Anthropic 无隶属或背书关系；使用 Claude Code 需要遵守其适用条款并由部署者自行配置服务端认证。
