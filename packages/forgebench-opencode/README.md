# @forgebench/opencode

Forgebench plugin for **OpenCode 2.x only** (no 1.x hooks, no `config()` fallback). One V2 `Plugin.define`
entry, loaded from the root `server.js`, compiled from TypeScript into `dist/`. The OpenCode host provides
`@opencode/plugin`, so nothing is installed at runtime.

The plugin is **self-contained**. It does not need, download, locate, read credentials from, or run the
Forgebench CLI. Browser sign-in, the governed model gateway, model discovery, and session, context and
trace delivery all go straight from OpenCode to your Forgebench deployment. The CLI stays an optional
manager (discovery, health checks, repair, historical import); its absence changes nothing here.

## Install

Requires OpenCode 2.x (`opencode --version`). OpenCode 2.x is the `@opencode/cli` npm package; the old
`opencode-ai` package stops at 1.19.5 and owns the same `opencode` command, so remove it first:

```sh
npm uninstall -g opencode-ai && npm install -g @opencode/cli
```

Then use only OpenCode commands:

```sh
opencode plugin add @forgebench/opencode
opencode auth login forgebench
```

OpenCode installs the package and registers the Forgebench provider. Connect with `/connect` →
**ForgeBench gateway key** (or the command above) and paste the gateway key a workspace admin issued to
you, restart OpenCode if it asks you to, then pick a Forgebench model in `/models`. No options or JSON
edits are needed for the hosted service at `https://api.forgebench.ai`.

**Browser sign-in is switched off by default.** `/connect` offers only the gateway key until key
selection on the consent page is reworked (FB-919). Set the `auth` option to `"oauth"` to offer browser sign-in instead of the API key.
A connection already made through browser sign-in keeps working.

In `/models` each entry reads as the model and the route that serves it, for example
`Gemini 3.8 Flash (Gemini API)`, `Gemini 3.8 Flash (Vertex)` and `Gemini 3.8 Flash (OpenRouter)`: the same
model over different credentials in your workspace, each at its own price. `Auto: …` entries are virtual models, so they show no price.
The catalog is read when OpenCode starts (up to 15 s) and retried in the background if the gateway is slow.

## What browser sign-in gives you (`auth: "oauth"`)

Browser sign-in runs the same OIDC loopback PKCE login as the Forgebench CLI, then asks you to approve
model access, which asks for your password a second time. It stores **two separate grants** in
OpenCode's own credential store:

| Grant | Used for | Where it lives |
| --- | --- | --- |
| Model key | `/v1/models` and every governed model request | OAuth `access` field |
| Reporting key | session, context, trace and task delivery (`sessions:write` only) | secret OAuth `refresh` field |

They are different keys with different permissions. A pasted gateway key creates no reporting
credential.

The model key must be one a workspace admin issued to you that has not been used yet. If there is none to
offer, or you decline the consent page, a reconnect keeps the model key OpenCode already holds and stores the
new reporting key. A first connection fails with that explanation; the unused reporting key stays on the
server until your next sign-in from this install replaces it, or you revoke it in the console. Ask an admin for a developer key, or connect with a pasted key. The remote MCP server is a third, independent grant handled by OpenCode's own MCP OAuth.
Keys never appear in URLs, logs, provider options or browser pages. The plugin never reads or writes
another tool's credential store.

## Options

Passed as `plugins: [{ "package": "<dir or name>", "options": { ... } }]`. Omit options for the hosted
defaults. Claude Agent context defaults off; other features default on; an explicit `false` turns it off, and all off registers nothing.

| Option | Use |
| --- | --- |
| `url` | The control plane: sign-in and MCP, and models and reporting when there is no data plane (default `https://api.forgebench.ai`). Must be `https` (plain `http` only on loopback); anything else disables every network feature. |
| `dataPlaneUrl` | The data plane, for models and reporting, as `https://host[:port]` (else `FORGEBENCH_DATA_PLANE_URL`). See below. |
| `claudeAgentContext` | `true` opts Claude Agent primary sessions into client-side delegation advice and identity. Requires `gateway`. Pinned per session; off or unavailable policy pins identity without advice. Children receive identity only. Gateway-funded models are unaffected. |
| `gateway` | Register the `forgebench` provider, model discovery and per-request credentials. |
| `auth` | Which `/connect` methods are offered: `"auto"` (default) and `"key"` offer the gateway key only, `"oauth"` offers browser sign-in only, `"none"` offers neither. |
| `apiKey` | Static gateway key for headless/CI setups (prefer `/connect` or the env var). |
| `reporting` | Direct session/context delivery. `sync: false` is accepted as the same opt-out. |
| `context` | `false` keeps reporting on but sends no repository, branch or remote. |
| `traces` | `false` stops tool and session spans. |
| `task` | `{ "connectionId": "<uuid>", "taskId": "ENG-123" }`: an explicit task selection declared at session start. Never inferred from a branch. |
| `mcp` / `mcpUrl` | Remote MCP server `forgebench` (default `<url>/mcp`). An existing `forgebench` MCP entry is left alone. |
| `models` | Fallback models used before the first successful `/v1/models` response. |
| `headers` | Extra routing headers on the provider. `Authorization` is ignored. |
| `executable` | Accepted for old configs and ignored. |

## Data plane

A workspace that runs its own ForgeBench data plane has two addresses. Model calls, the catalog, session
reports and traces go to the data plane; sign-in, MCP and capture policy stay on `url`. Without a data plane
both are `url`.

The plugin takes the data plane from `dataPlaneUrl`, then `FORGEBENCH_DATA_PLANE_URL`, then the address it saved
earlier, then what `GET <url>/v1/auth/whoami` says. It never sends to one address what belongs to the other, and
when it cannot tell, it sends nothing:

| Situation | What happens |
| --- | --- |
| `whoami` lists no data plane, or the server predates them | Everything goes to `url`. |
| `whoami` cannot say, or cannot be reached (a `403` included), and no address is known | Model calls fail, reports queue, and it is asked again. |
| `url` is a deployment without `whoami` (HTTP 404) and `mcpUrl` names another host | Models go to `url`. No report is sent. |
| No key is connected | Model calls fail: connect first. |
| `whoami` rejects the key (401), also after one credential refresh | Nothing is sent, whatever address is saved: connect again. |
| The data plane has no usable address | Nothing is sent. An administrator has to fix it. |
| The listed address changed, or the data plane disappeared | Nothing is sent until `dataPlaneUrl` names the address to use. |
| `dataPlaneUrl` differs from the listed address | Nothing is sent. The option is never overridden. |
| `url` is itself the data plane | Models work. Reports wait until `url` names the control plane (or `mcpUrl` already does). |
| 403 `workspace_on_data_plane` | `whoami` is read once more, nothing is resent, and the message says what to confirm. |

Since 0.3.0, the plugin needs `whoami` to answer before it sends model calls, unless a data plane address is configured or saved. A "no data plane" answer is checked again after five minutes.

To confirm an address, set `dataPlaneUrl` to it. To go back to `url` after a data plane is removed, set `dataPlaneUrl` to `url`, restart OpenCode, then remove it: a `dataPlaneUrl` equal to `url` sends nothing while a data plane is listed. The reason
for a hold is logged and shown on the Forgebench connection.

If your config already defines a `forgebench` provider for a different host, the plugin leaves it exactly
as it is, does not send it any Forgebench credential, and records the conflict in plugin storage.

## Company certificate authority

The plugin's own requests (sign-in, model discovery, reporting), to `url` and to the data plane, trust the OS
store and the PEM file named by `FORGEBENCH_CA_BUNDLE`. OpenCode sends model requests itself, so start OpenCode with
`NODE_EXTRA_CA_CERTS` set to the same file (or `NODE_USE_SYSTEM_CA=1` for a CA in the OS store).
Certificate checks are never turned off.

OpenCode waits up to 15 seconds at startup for the gateway catalog. A successful
response replaces the configured list, including when there are zero eligible
chat models. A 401 or 403 also clears the visible list. A timeout, network error or 5xx keeps the
current key's last list and retries in the background (5, 15, 45 and 120 s). Entries are named from the
gateway's `display_name` and `route` (see above), falling back to a curated label or the model ID.

```mermaid
stateDiagram-v2
    [*] --> Discovering: registerGateway
    Discovering --> GatewayModels: fetchModels returns an eligible list, including empty
    Discovering --> GatewayModels: 401 or 403 clears the list
    Discovering --> Fallback: no credential, transient error, or startup deadline
    Fallback --> GatewayModels: late success, background retry or credential refresh succeeds
    GatewayModels --> CheckingAccount: credential change hides the previous list
    CheckingAccount --> GatewayModels: current key returns catalog or denial
    CheckingAccount --> GatewayModels: same key and transient failure restore its last list
    CheckingAccount --> NoModels: signed out or new key cannot fetch
```

## Credentials, in order

Model requests: the active OpenCode connection, then the `apiKey` option, then `FORGEBENCH_GATEWAY_KEY`.
Reporting: the reporting key from the active connection, else the explicit `FORGEBENCH_API_KEY`. Those
environment variables are optional headless overrides that you set yourself; the plugin never writes them.
A credential stored for another deployment is never used.

## What is sent, and when

- **Gateway:** `Authorization`, `X-Forgebench-Session-Id`, `X-Forgebench-Harness: opencode` and a fresh
  `X-Client-Request-Id` go only to the data plane (`url` when there is none). Budgets, model policy, metering and audit
  stay server-side, and usage is measured at the gateway. The plugin never uploads token usage, so
  nothing is counted twice.
- **Sessions:** on session start and end, `POST /v1/sessions/meta` with the full native session id,
  real parent id for subagents, timestamps, safe repository/branch names and counters. Prompts, code,
  paths and tool inputs are never sent.
- **Traces:** OpenCode has no native OpenTelemetry exporter, so the plugin builds its own metadata-only
  spans from OpenCode's tool hooks (tool name, timing, status, parentage) and posts them with the
  reporting key. This requires a backend that returns an explicit storage receipt; otherwise the plugin
  reports traces as unsupported and stops trying for an hour. It does not claim OTel.
- **Reliability:** a bounded local spool, exponential backoff with jitter, `Retry-After`, no replay of
  400/403/409/422, and a pause after a `401` (revoked or expired grant) until you sign in again. Capture
  policy (`off`, `local`, `otel`, ...) is checked before every upload.

Features that depend on backend capabilities that may not be deployed yet are isolated in
`src/core/proposed.ts` and fail closed.

## Layout

- `src/core/`: runtime-independent modules (backend client, sign-in, queue, delivery, redaction,
  payloads, catalog). They import nothing from `@opencode/*`, so a future OpenCode 1.x package can reuse them.
- `src/v2/` and `src/server.ts`: the OpenCode 2.x adapter (`Plugin.define`, `setup`, integration and
  session hooks).

## Develop

```sh
npm ci
npm run typecheck
npm test          # clean build, then node --test (core, V2 adapter, sign-in, release scripts)
npm run smoke     # real OpenCode 2.x in a throwaway HOME/XDG tree with a fake backend; skips if not installed
```
