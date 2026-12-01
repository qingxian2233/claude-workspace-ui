# Frontend API contract

The production UI expects the backend to serve the frontend and API from the same origin. The local preview intercepts requests and returns mock data; it does not implement these production services.

## Authentication and workspace information

- `GET /api/auth` → `{ authenticated, account? }`
- `POST /api/login` with `{ account, key }` → `{ account }`; the server establishes its own secure session.
- `POST /api/logout` ends the server session.
- `GET /api/info` → `{ account, role, remoteBrowserUrl?, workspace, network, claudeVersion, maxUpload, maxEdit }`.

Use `role: "owner"` only when the authenticated server-side identity has that role. Return `remoteBrowserUrl` only when the user is allowed to use the separately secured remote browser. The UI uses both fields to display the feature; they do not replace backend authorization.

## Sessions, files, and terminal

The UI uses `/api/sessions` for listing and creating sessions, `/api/sessions/:id` for rename and close operations, and `/api/files` plus `/api/file` for workspace file operations. Terminal sessions use a same-origin WebSocket at `/ws?session=<id>&cols=<n>&rows=<n>` with JSON `input`, `resize`, `ready`, `output`, and `exit` messages.

File and session endpoints must enforce the authenticated account boundary, workspace path boundary, upload limits, and the server's permission policy. The frontend must not be treated as an isolation boundary.

## Structured chat

Structured chat is exposed through `/api/chat/capabilities`, catalog/history/session message endpoints, and `/ws?chat=<id>`. The UI expects protocol version 2 with event sequencing and reconnect support. A backend that does not implement the protocol should return a clear unsupported response; the UI can still present its terminal and file features where available.

The complete production backend is intentionally outside this repository. Integrators should map these endpoints to their own reviewed service and test authentication, account isolation, reconnect behavior, and file path validation before deployment.
