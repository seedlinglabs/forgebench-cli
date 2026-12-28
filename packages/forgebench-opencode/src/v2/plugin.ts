import { registerClaudeContext } from "./claude-context.js"
import { installTrust } from "../core/trust.js"
import { createRequire } from "node:module"
import type { Plugin } from "@opencode/plugin"
import { registerGateway } from "./gateway.js"
import type { GatewayDependencies, ModelRefresh } from "./gateway.js"
import { registerOnboarding } from "./onboarding.js"
import type { OnboardingDependencies } from "./onboarding.js"
import { resolveOptions } from "./options.js"
import { createInstallId } from "./identity.js"
import { createPlanes } from "../core/plane.js"
import { PROVIDER_ID } from "./options.js"
import { createReporting } from "./reporting.js"
import type { ReportingDependencies } from "./reporting.js"

export const PLUGIN_ID = "forgebench"
const REFRESH_EVENT = /^(credential\.(updated|switched|removed)|integration\.updated)$/
export type PluginDependencies = GatewayDependencies & {
  oauth?: OnboardingDependencies
  reporting?: ReportingDependencies
}

/** A held data plane address is logged and shown on the connection; once per message. */
function planeNotices(ctx: Plugin.Context) {
  let told: string | undefined
  let heard = false
  return (message: string | undefined) => {
    const first = !heard
    if (!first && message === told) return
    heard = true
    told = message
    if (message) console.warn(JSON.stringify({ component: "forgebench.data_plane", message }))
    void (async () => {
      // A hold saved by an earlier run is cleared; without one there is nothing to undo.
      if (first && !message && !(await ctx.storage.get("data-plane-status"))) return
      await ctx.storage.set("data-plane-status", message ?? null)
      const connection = await ctx.integration.connection.active(PROVIDER_ID)
      if (connection) await ctx.integration.connection.status({ integrationID: PROVIDER_ID, connection, status: message ? { status: "needs_auth", message } : undefined })
    })().catch(() => {})
  }
}

function packageVersion(): string {
  try { return String((createRequire(import.meta.url)("../../package.json") as { version?: unknown }).version ?? "0.0.0") } catch { return "0.0.0" }
}

/**
 * V2 adapter: composes independent features, each failing closed on its own.
 * The plugin is self-contained. It never installs, locates, reads credentials
 * from, or spawns the Forgebench CLI; the CLI is an optional manager only.
 */
export async function setup(ctx: Plugin.Context, deps: PluginDependencies = {}): Promise<Plugin.Cleanup | void> {
  const resolved = resolveOptions(ctx.options)
  // A malformed or non-https deployment url disables every network feature (fail closed).
  if (resolved.urlError || !resolved.url) { await ctx.storage.set("config-error", "invalid-url").catch(() => {}); return }
  const { gateway, reporting, mcp } = resolved
  if (!gateway && !reporting && !mcp) return

  // Before the first request: sign-in, model discovery and reporting may sit behind a private CA.
  // The set grows as addresses become known: a data plane `whoami` names, or the control plane it confirms.
  const trusted = new Set<string>()
  const trust = (address: string) => { trusted.add(new URL(address).origin) }
  trust(resolved.url)
  if (resolved.dataPlane) trust(resolved.dataPlane.url)
  installTrust(trusted)
  const planes = gateway || reporting ? createPlanes({
    url: resolved.url,
    dataPlane: resolved.dataPlane,
    mcpOrigin: resolved.mcpOrigin,
    store: ctx.storage,
    fetchImpl: deps.models?.fetchImpl ?? deps.reporting?.fetchImpl,
    tell: planeNotices(ctx),
    trust,
  }) : undefined
  const context = resolved.claudeAgentContext && gateway ? await registerClaudeContext(ctx, gateway, planes) : undefined
  const installId = deps.reporting?.installId ?? createInstallId(ctx.storage)
  const conflicts = (what: string) => { void ctx.storage.set(`config-conflict:${what}`, true).catch(() => {}) }

  let refreshModels: ModelRefresh | undefined
  if (gateway) {
    refreshModels = await registerGateway(ctx, gateway, { ...deps, planes }, { onConflict: conflicts })
    await registerOnboarding(ctx.integration, gateway, reporting !== undefined, installId, deps.oauth, () => planes?.current().control ?? gateway.url)
  }
  if (mcp) {
    await ctx.mcp.transform((editor) => {
      const existing = editor.get("forgebench")
      // An existing `forgebench` MCP entry is user config: leave it exactly as it is.
      if (existing) { if (existing.type !== "remote" || existing.url !== mcp.url) conflicts("mcp"); return }
      editor.set("forgebench", { type: "remote", url: mcp.url, oauth: { client_id: "forgebench-opencode" } })
    })
  }

  const report = reporting
    ? createReporting(ctx, { ...reporting, url: resolved.url }, { sdkVersion: packageVersion(), installId, planes, ...deps.reporting })
    : undefined
  await report?.registerToolHooks()
  if (!report && !refreshModels) return context ? () => context.dispose() : undefined
  const models = refreshModels
  const stop = new AbortController()
  const subscription = (async () => {
    for await (const event of ctx.event.subscribe({ signal: stop.signal })) {
      report?.observe(event)
      if (event.type === "credential.switched" && event.data.integrationID !== PLUGIN_ID) continue
      if (REFRESH_EVENT.test(event.type)) {
        if (refreshModels) void refreshModels(event.type !== "integration.updated")
        void report?.credentialChanged()
      }
    }
  })().catch(() => {})
  return async () => {
    models?.dispose()
    await context?.dispose()
    stop.abort()
    await subscription
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([report?.flush(), new Promise(resolve => { timer = setTimeout(resolve, 2000) })])
    } finally { clearTimeout(timer); report?.dispose() }
  }
}
