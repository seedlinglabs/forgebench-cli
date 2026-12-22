import { normalizeOrigin, planeOrigin } from "./backend.js"
import { record, str } from "./json.js"
import { parseTaskSelection } from "./tasks.js"
import type { TaskSelection } from "./tasks.js"

export const PROVIDER_ID_VALUE = "forgebench"
export const SESSION_HEADER = "X-Forgebench-Session-Id"
export const HARNESS_HEADER = "X-Forgebench-Harness"
export const CLIENT_REQUEST_HEADER = "X-Client-Request-Id"
/** Explicit user/deployment override, documented for headless use. Never written by this plugin. */
export const GATEWAY_KEY_ENV = "FORGEBENCH_GATEWAY_KEY"
/** Explicit reporting override for headless use. Never written by this plugin. */
export const REPORTING_KEY_ENV = "FORGEBENCH_API_KEY"
export const DEFAULT_URL = "https://api.forgebench.ai"
export const DATA_PLANE_ENV = "FORGEBENCH_DATA_PLANE_URL"

export type AuthMode = "auto" | "oauth" | "key" | "none"
const AUTH_MODES = new Set(["auto", "oauth", "key", "none"])

export type CoreOptions = {
  claudeAgentContext: boolean
  /** The control plane: sign-in and MCP. Also models and reports while there is no data plane. */
  url?: string
  /** `dataPlaneUrl` (pinned) or `FORGEBENCH_DATA_PLANE_URL`: where models and reports go. */
  dataPlane?: { url: string; pinned: boolean }
  /** Origin of an explicit `mcpUrl`. */
  mcpOrigin?: string
  /** Set when `url` or the data plane address is malformed: every network feature fails closed. */
  urlError?: string
  gateway?: { auth: AuthMode; apiKey?: string; headers: Record<string, string>; models: unknown[] }
  /** Direct session/context/trace/task reporting. `sync:false` is kept as the opt-out alias. */
  reporting?: { context: boolean; traces: boolean; tasks: boolean; task?: TaskSelection }
  mcp?: { url: string }
}

/**
 * Plugin options -> resolved config, runtime-independent. Features default on;
 * explicit `false` (or any non-boolean) disables them. `executable` is accepted
 * and ignored: the plugin never runs another program.
 */
export function resolveCoreOptions(options: unknown, env: Record<string, string | undefined> = process.env): CoreOptions {
  const o = record(options)
  const on = (...names: string[]) => names.every((name) => o[name] === undefined || o[name] === true)
  let url: string | undefined
  let urlError: string | undefined
  try { url = normalizeOrigin(str(o.url) ?? DEFAULT_URL) } catch (error) { urlError = (error as Error).message }
  const named = str(o.dataPlaneUrl)
  const planeValue = named ?? str(env[DATA_PLANE_ENV])
  const plane = planeValue ? planeOrigin(planeValue) : undefined
  if (planeValue && !plane) urlError = "Forgebench dataPlaneUrl must be https://host[:port] with no path"
  let mcpOrigin: string | undefined
  try { mcpOrigin = planeOrigin(new URL(str(o.mcpUrl) ?? "").origin) } catch {}
  const headers: Record<string, string> = { [HARNESS_HEADER]: "opencode" }
  for (const [name, value] of Object.entries(record(o.headers))) {
    if (name.toLowerCase() !== "authorization" && typeof value === "string") headers[name] = value
  }
  const task = parseTaskSelection(o.task)
  return {
    url, urlError, claudeAgentContext: o.claudeAgentContext === true,
    ...(plane ? { dataPlane: { url: plane, pinned: named !== undefined } } : {}),
    ...(mcpOrigin ? { mcpOrigin } : {}),
    gateway: on("gateway") ? {
      auth: typeof o.auth === "string" && AUTH_MODES.has(o.auth) ? o.auth as AuthMode : "auto",
      apiKey: str(o.apiKey), headers, models: Array.isArray(o.models) ? o.models : [],
    } : undefined,
    reporting: on("reporting", "sync") ? { context: o.context !== false, traces: o.traces !== false, tasks: task !== undefined, ...(task ? { task } : {}) } : undefined,
    mcp: on("mcp") ? { url: str(o.mcpUrl) ?? (url ? `${url}/mcp` : "") } : undefined,
  }
}
