# Backend API

The `backend/` service serves the workbench and its same-origin HTTP/WebSocket API from a private Unix socket. The `deploy/gateway.mjs` process forwards HTTP requests and WebSocket upgrades over that socket. Docker publishes the gateway only on host loopback; external access uses SSH local forwarding.

Authentication uses one operator-defined web account name and a random per-instance access key stored in the private `workspace_state` volume. Successful login establishes a signed, HttpOnly, SameSite session cookie. Login is rate-limited. The backend enforces the session cookie on all `/api/*` routes and terminal/chat WebSockets.

`GET /api/info` returns the generic instance label, workspace path, proxy state, Claude Code version, upload/edit limits, and optional remote-browser capability. The configured role is `owner` for the sole operator; this does not imply that another person should receive the instance key or Claude account credentials.

The application API includes session and terminal operations, file operations, Claude settings and usage panels, and structured chat with event sequencing and reconnect support. `backend/server.mjs`, `backend/chat-bridge.mjs`, `backend/claude-service.mjs`, and `backend/file-ops.mjs` are the service implementation.

## Exchange marks (workspace)

`backend/exchange-marks.mjs` notes which finished turns left new files in `/workspace/exchange`. A mark is set only when Claude Code itself reports the end of a turn, as completed or as stopped by the user. A crash, a process exit, a service restart or a closed browser sets none. A mark never starts an upload.

- `GET /api/exchange/marks` → `{ marks: [{ sessionId, name, outcome: "completed"|"stopped", at, files, truncated }] }`
- `POST /api/exchange/marks/dismiss` `{ sessionId }` → `{ marks }`
- `POST /api/exchange/clean` `{ files: [{ path, version, sha256 }] }` → `{ removed, kept }`. Moves files to `/workspace/exchange/.synced`, each only if it still has that `version` and, after the move, that content (both from `GET /api/nas/files`). Deletes nothing.
- `GET /api/exchange/held` → `{ items: [{ id, path, size, at, changed }], bytes }`, newest first. `changed`: the content is not, or is no longer, known to be what was synced.
- `POST /api/exchange/held/restore` `{ ids }` → `{ restored: [{ id, path }], failed: [{ id, reason }] }`. `path` differs from the original when that name is taken; nothing is overwritten. The held name stays as a hard link of the same file; while it is one, the entry is not listed.
- There is deliberately no request that deletes held files; see [DEPLOYMENT](DEPLOYMENT.md#shared-folder-of-this-machine).
- The `/ws?events=1` feed sends `{ type: "exchange-marks" }` when they change.

Terminal sessions have no structured end-of-turn signal and set no marks; their files can still be selected.

## NAS sync (`nas-sync`)

The gateway sends `/api/nas/*` to the `nas-sync` service over its own Unix socket, not to the workspace. For each request it first asks the workspace's `GET /api/auth` with the browser's cookie, then forwards the request without the cookie. The account is not part of the request: each gateway has one account's socket, and `nas-sync` takes the account from the socket. Changing requests need the same `Origin` and `X-Workspace-Request: 1` as the rest of the API. Without a login the answer is `401`; without the service it is `503` with code `nas_unavailable`. While a chat turn is running (`conversationRunning` in the reply of `GET /api/auth`), the gateway refuses `POST /api/nas/tasks` with `409 conversation_running`; retrying an existing task stays possible. Errors are `{ error, code }`.

| Request | Body | Reply |
| --- | --- | --- |
| `GET /api/nas/status` | | Folder: `{ account, mode: "folder", target: { directory }, credentials: null, freeBytes, problem, limits }`. WebDAV: `{ account, mode: "webdav", target: { origin, directory }, credentials: { configured, updatedAt, problem? }, problem: null, limits }` |
| `PUT /api/nas/credentials` | `{ username, password }` | `{ configured, updatedAt }`; neither value is ever returned |
| `DELETE /api/nas/credentials` | | `{ configured: false }` |
| `POST /api/nas/test` | `{}` | `{ ok, directoryExists }`, read-only check with the saved credentials. This and the two rows above exist only for WebDAV |
| `GET /api/nas/files` | | `{ files: [{ path, size, version, synced, update, sha256? }], rejected: [{ path, reason }], truncated }` |
| `POST /api/nas/tasks` | `{ id, sessionId, confirmed: true, files: [{ path, version, update? }] }` | `202` task, or `200` with the existing task for a repeated `id` |
| `GET /api/nas/tasks` | | `{ tasks }`, the newest 20 without file lists |
| `GET /api/nas/tasks/:id` | | task with `files`, `totals` and `manifest` |
| `POST /api/nas/tasks/:id/retry` | `{}` | `202` task; no effect while it runs or once completed |

- `id` is a UUID chosen by the client and makes creation idempotent. The same `id` with other files is `409 task_id_used`. `sessionId` is a UUID or `null`; it is a label supplied by the page and is not checked against the session list.
- `version` identifies the file state the user saw. A file that changed since then is refused with `409 changed`.
- `sha256` is present for synced files: the content that was synced as this `version`.
- `update` in the listing marks a changed file whose earlier version this service put at the target (folder only). Sending `update: true` confirms that this version may be replaced; without it the file is a conflict. The old version is kept in `.history`.
- `503 target_missing`: the marker of the target folder is not there, usually because the disk is not mounted.
- There is no field for a NAS URL, account or remote path, and unknown fields are refused. The target is always the configured folder plus the path relative to the exchange folder.
- Task states: `queued`, `preparing`, `uploading`, then `completed`, `partial`, `failed` or `interrupted`. File states: `pending`, `uploading`, `synced`, `conflict`, `failed`.
- `manifest` is `{ version, taskId, sessionId, account, createdAt, files: [{ path, size, sha256 }] }`. It is written before the first upload and kept in the service's state volume; it is not uploaded.

### From the NAS to the workspace

Only for a folder of this machine, and only if the inbox volume is mounted; otherwise `inbox` in the status is `null` and these requests answer `404 no_inbox`. `GET /api/nas/status` contains `inbox: { directory: "/workspace/inbox", freeBytes, problem }`.

| Request | Body | Reply |
| --- | --- | --- |
| `GET /api/nas/inbox/files` | | `{ files: [{ path, size, version, synced, update, fromSync, sha256? }], rejected: [{ path, reason, settling? }], truncated, inbox: { items: [{ path, size, version }], bytes, truncated } }` |
| `GET`/`POST /api/nas/inbox/tasks`, `GET …/:id`, `POST …/:id/retry` | as for `/api/nas/tasks` | the same tasks in the other direction, with their own IDs and queue |
| `POST /api/nas/inbox/remove` | `{ files: [{ path, version }] }` | `{ removed: [path], failed: [{ path, reason }] }`; removes copies in the inbox, never anything on the NAS. `409 busy` while a task of this direction runs |

- `synced`: this version is in the inbox. `update`: an older version is; `update: true` in the task replaces it, and the older copy is not kept. `fromSync`: this service put the file there from the exchange folder.
- `settling`: the file changed less than five seconds ago, so an upload may still be running. It can be selected once it has been still for that long. An upload that pauses for longer cannot be told from a finished one.
- These tasks may start while a chat turn is running.
- The inbox is mounted read-only in the workspace. File requests that would change it answer `403`.

## Reconnecting

On reconnect the page sends its last `epoch` and `after` cursor, and the bridge replays only the missing events. The full history is sent only when that cursor is no longer valid, for example after the workspace restarted.

A full history is one `history` frame with the newest page only: `{ messages, before, truncated }`, about 128 KB. `GET /api/sessions/{id}/messages?before=<n>` returns the next older page in the same form; `before` is `null` at the beginning. The cursor is a byte offset in the transcript: values not handed out by the server answer `400` or `409`. A page never separates a tool call from its result.

Messages carry only what the page displays, in history and live (`backend/chat-history.mjs`): image data, `toolUseResult`, thinking signatures and hidden text are left out, tool output is cut at 12000 characters with `full_length` giving its length. The transcript itself is not changed.
