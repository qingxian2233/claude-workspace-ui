# Claude Workspace UI

A self-hosted web workbench UI for Claude Code, with structured chat, a browser terminal, project files, settings, and responsive layouts. This repository includes frontend source and a local mock preview; **it does not include a production backend or authentication service**.

## Run locally

Requires Node.js 18 or newer. The terminal assets are vendored, so the preview needs no npm install:

```sh
npm start
```

Open `http://127.0.0.1:18460/`. For the mock only, sign in as `owner` or `member` with any non-empty key. These are demonstration identities, not real accounts. Mock data resets when the page is refreshed.

Run the JavaScript syntax checks with `npm run check`. Set `PORT` to use another local port. The preview binds to `127.0.0.1` only.

The mock preview is not production authentication. Do not expose it publicly or enter real access keys or Claude credentials. Production use requires a separately implemented authenticated same-origin API, WebSocket service, and Claude Code runtime; see [`docs/API-CONTRACT.md`](docs/API-CONTRACT.md).

This independent project is not affiliated with or endorsed by Anthropic. Claude and Claude Code are Anthropic product names and trademarks. See [`LICENSE`](LICENSE) and [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).
