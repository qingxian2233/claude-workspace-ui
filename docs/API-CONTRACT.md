# Backend API

The `backend/` service serves the workbench and its same-origin HTTP/WebSocket API from a private Unix socket. The `deploy/gateway.mjs` process forwards HTTP requests and WebSocket upgrades over that socket. Docker publishes the gateway only on host loopback; external access uses SSH local forwarding.

Authentication uses one operator-defined web account name and a random per-instance access key stored in the private `workspace_state` volume. Successful login establishes a signed, HttpOnly, SameSite session cookie. Login is rate-limited. The backend enforces the session cookie on all `/api/*` routes and terminal/chat WebSockets.

`GET /api/info` returns the generic instance label, workspace path, proxy state, Claude Code version, upload/edit limits, and optional remote-browser capability. The configured role is `owner` for the sole operator; this does not imply that another person should receive the instance key or Claude account credentials.

The application API includes session and terminal operations, file operations, Claude settings and usage panels, and structured chat with event sequencing and reconnect support. `backend/server.mjs`, `backend/chat-bridge.mjs`, `backend/claude-service.mjs`, and `backend/file-ops.mjs` are the service implementation.
