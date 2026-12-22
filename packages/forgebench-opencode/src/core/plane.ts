/**
 * Where is the control plane, and where is the data plane? `url` is the control
 * plane. With no data plane both are `url` and nothing changes. Otherwise models
 * and reports go to the data plane: `dataPlaneUrl`, then
 * `FORGEBENCH_DATA_PLANE_URL`, then the address saved here, then what `whoami`
 * on `url` says. The two addresses never stand in for each other: a
 * `dataPlaneUrl` equal to `url` is not an address, only the confirmation that a
 * data plane was removed.
 *
 * What `whoami` says: `data_plane: null` is no plane; neither `data_plane` nor
 * `own_data_plane` is a server that predates planes, so also none. Anything else
 * without `data_plane` is unknown: the saved address holds, and without one
 * nothing is sent until an answer comes.
 *
 * The plugin has no dialog to ask in, so every confirmation is a config edit.
 */
import { BackendError, planeOrigin, request } from "./backend.js"
import { digest, fingerprint, ownerOf } from "./idempotency.js"
import { record, str } from "./json.js"
import type { Json } from "./json.js"
import type { KeyValueStore } from "./store.js"

export const REFUSED_CODE = "workspace_on_data_plane"
const REJECTED = "Your ForgeBench key was rejected. Connect again (/connect). Nothing was sent."
/** A held address is asked about again at most this often; an unknown one on every use. */
export const RECHECK_MS = 60_000
/** "No plane" is asked about again after this long: a workspace can move onto one while OpenCode runs. */
const NO_PLANE_RECHECK_MS = 5 * 60_000

/**
 * `data` absent: nothing is sent. `control` absent: no report is sent. `why` is for the user.
 * `retry`: nothing is known yet, so the next use asks again.
 */
export type Route = { data?: string; control?: string; why?: string; retry?: boolean; rejected?: boolean }
/** What is saved per control plane and workspace. `held`: nothing may be sent until it is confirmed or fixed. */
type Pin = { origin?: string; held?: "address" | "changed" }

export type PlaneOptions = {
  url: string
  /** `pinned`: from the plugin option, which a different server answer may not override. */
  dataPlane?: { url: string; pinned: boolean }
  /** Origin of an explicit `mcpUrl`: the config's own word for the control plane. */
  mcpOrigin?: string
  store: Pick<KeyValueStore, "get" | "set" | "remove">
  fetchImpl?: typeof fetch
  now?: () => number
  timeoutMs?: number
  /** An address requests are about to go to, before the first one does. */
  trust?: (origin: string) => void
  /** The held reason, or `undefined` once an answer needs none. */
  tell?: (message: string | undefined) => void
}

export type Planes = ReturnType<typeof createPlanes>

export function createPlanes(options: PlaneOptions) {
  const { url, store } = options
  const configured = options.dataPlane?.url
  const confirmsNone = configured === url
  /** The configured data plane address. `url` never is one. */
  const named = confirmsNone ? undefined : configured
  const setting = options.dataPlane?.pinned ? "dataPlaneUrl" : "FORGEBENCH_DATA_PLANE_URL"
  const now = options.now ?? Date.now
  const known = new Map<string, { route: Route; tenant?: string; at: number }>()
  const asking = new Map<string, Promise<Route>>()
  let latest: Route = configured ? { data: configured, control: url } : { data: url }

  const pinKey = (tenant: string) => `plane:${fingerprint(url).slice(0, 32)}:${tenant}`
  const tenantKey = (key: string) => `plane-tenant:${ownerOf(url, key)}`
  const read = (key: string) => store.get(key).catch(() => undefined)
  const parsePin = (value: unknown): Pin | undefined => {
    const saved = record(value)
    const stored = planeOrigin(saved.origin)
    const origin = stored === url ? undefined : stored
    const held = saved.held === "address" || saved.held === "changed" ? saved.held : undefined
    return origin || held ? { ...(origin ? { origin } : {}), ...(held ? { held } : {}) } : undefined
  }
  /** A server-named address: a bare origin, and plain http only when `url` itself is (loopback). */
  const offered = (value: unknown) => {
    const origin = planeOrigin(value)
    return origin && (!origin.startsWith("http:") || url.startsWith("http:")) ? origin : undefined
  }
  const through = (data: string): Route => ({ data, control: url })
  const held = (why: string): Route => ({ control: url, why: `${why} Nothing was sent.` })

  /** `pin` in the result: absent keeps what is saved, `null` forgets it. */
  function decide(doc: Record<string, unknown> | undefined, pin: Pin | undefined, unrouted: boolean): { route: Route; pin?: Pin | null } {
    /** Nothing was said about a plane: what this machine already knows holds. */
    const unanswered = (): Route => {
      if (named) return through(named)
      if (pin?.held) {
        return held(pin.held === "address"
          ? "Your workspace runs on its own ForgeBench deployment, but it has no usable address. Ask your administrator to fix it."
          : "Your ForgeBench deployment's address is not confirmed. Set the dataPlaneUrl option to confirm it.")
      }
      if (pin?.origin) return through(pin.origin)
      // `url` has no whoami and `mcpUrl` names another control plane: an older deployment. No reports to it.
      if (unrouted && options.mcpOrigin && options.mcpOrigin !== url) return { data: url }
      return { why: "Could not check where your workspace's data goes. Nothing was sent; it is checked again on your next request.", retry: true }
    }
    if (!doc) return { route: unanswered() }

    if (doc.own_data_plane === true) {
      const control = offered(doc.control_origin)
      if (named) {
        return { route: { why: `url (${url}) is a ForgeBench deployment, but dataPlaneUrl names ${named}. Set url to your control plane. Nothing was sent.` } }
      }
      if (control && control === options.mcpOrigin) return { route: { data: url, control } }
      return { route: { data: url, why: control
        ? `${url} is your ForgeBench deployment and its control plane is ${control}. No report is sent until you confirm it: set url to ${control} and dataPlaneUrl to ${url}.`
        : `${url} is a ForgeBench deployment and did not name its control plane. No report is sent until url is your control plane and dataPlaneUrl is ${url}.` } }
    }
    if (!("data_plane" in doc)) {
      // A current server leaves the field out when its lookup failed; an older one knows no planes at all.
      // A saved address is never dropped on an answer that says nothing about planes.
      if (typeof doc.own_data_plane !== "boolean" && !pin && !named) return { route: through(url) }
      return { route: unanswered() }
    }
    if (doc.data_plane === null) {
      if (named) return { route: through(named), pin: { origin: named } }
      // `changed` without an address is a refusal: a "no plane" answer, perhaps sent before it, does not lift that.
      if (!confirmsNone && (pin?.origin || pin?.held === "changed")) {
        const why = pin.origin
          ? `ForgeBench no longer lists a deployment for this workspace, but this machine sends to ${pin.origin}.`
          : `${url} refused this workspace's data as belonging to its own deployment, but lists none.`
        return {
          route: held(`${why} To confirm there is none, set dataPlaneUrl to ${url}, restart OpenCode, then remove it.`),
          pin: { ...pin, held: "changed" },
        }
      }
      return { route: through(url), pin: null }
    }

    const info = record(doc.data_plane)
    const address = offered(info.origin)
    if (confirmsNone) {
      const instead = address && address !== url ? ` or set it to ${address}` : ""
      return { route: held(`${setting} is url (${url}), which is not a data plane, but your workspace runs on its own ForgeBench deployment. Remove it${instead}.`) }
    }
    if (named) {
      if (address && address !== named && options.dataPlane!.pinned) {
        return { route: held(`dataPlaneUrl is ${named}, but ForgeBench lists ${address} for this workspace. Update dataPlaneUrl once you have confirmed the address.`) }
      }
      return { route: through(named), pin: { origin: named } }
    }
    if (!address) {
      const fault = info.origin || info.reason === "address_invalid" ? "is not valid" : "is not set"
      return {
        route: held(`Your workspace runs on its own ForgeBench deployment, but its address ${fault}. Ask your administrator to fix it.`),
        // A refusal stays on record.
        pin: { ...pin, held: pin?.held === "changed" ? "changed" : "address" },
      }
    }
    if (pin && pin.origin !== address && (pin.origin || pin.held === "changed")) {
      return {
        route: held(`Your ForgeBench deployment's address is now ${address} (was ${pin.origin ?? "not confirmed"}). To confirm it, set dataPlaneUrl to ${address}.`),
        pin: { ...pin, held: "changed" },
      }
    }
    return { route: through(address), pin: { origin: address } }
  }

  /** Came from an answer or a saved address, not from having nothing to go on. */
  const answered = (route: Route) => !route.retry && Boolean(route.control || route.why)

  /** One answer at a time, so a late one cannot overwrite what a refusal just saved. */
  let applying: Promise<unknown> = Promise.resolve()
  function apply(key: string, answer: Record<string, unknown> | undefined, refused: boolean, status?: number): Promise<Route> {
    const next = applying.then(() => settle(key, answer, refused, status))
    applying = next.catch(() => {})
    return next
  }

  async function settle(key: string, answer: Record<string, unknown> | undefined, refused: boolean, status?: number): Promise<Route> {
    const id = ownerOf(url, key)
    // Only a whoami that names a workspace is an answer.
    const doc = answer && str(answer.tenant_id) ? answer : undefined
    const entry = known.get(id)
    const tenant = doc ? digest(str(doc.tenant_id)) : entry?.tenant ?? str(await read(tenantKey(key)))
    const unknown = !doc || (doc.own_data_plane !== true && typeof doc.own_data_plane === "boolean" && !("data_plane" in doc))
    // An unknown answer changes nothing already settled, for this key or another of the same workspace.
    if (unknown && !refused && status !== 401) {
      // A rejected key stays rejected until `whoami` accepts it.
      if (entry?.route.rejected) return entry.route
      const settled = entry ?? [...known.values()].find((other) => tenant && other.tenant === tenant && answered(other.route))
      if (settled && answered(settled.route)) {
        known.set(id, { ...settled, at: now() })
        return settled.route
      }
    }
    let pin = tenant ? parsePin(await read(pinKey(tenant))) : undefined
    // After a refusal a different address is never adopted by itself.
    if (refused) pin = { ...pin, held: "changed" }
    // 401: nothing may leave with this key, whatever is saved. A 403 can be a proxy in the way.
    if (status === 401) {
      if (refused && tenant) await store.set(pinKey(tenant), pin as Json).catch(() => {})
      const route: Route = { why: REJECTED, retry: true, rejected: true }
      known.set(id, { route, tenant, at: now() })
      return route
    }
    const decided = decide(doc, pin, status === 404)
    if (tenant) {
      if (doc) await store.set(tenantKey(key), tenant).catch(() => {})
      const save = decided.pin === undefined && refused ? pin : decided.pin
      if (save === null) await store.remove(pinKey(tenant)).catch(() => {})
      else if (save) await store.set(pinKey(tenant), save as Json).catch(() => {})
      for (const other of known.values()) if (other.tenant === tenant && !other.route.rejected) other.route = decided.route
    }
    for (const address of [decided.route.data, decided.route.control]) if (address) options.trust?.(address)
    known.set(id, { route: decided.route, tenant, at: now() })
    latest = decided.route
    // A passing failure to ask is not something for the user to fix.
    if (!decided.route.retry && (doc || decided.route.why)) options.tell?.(decided.route.why)
    return decided.route
  }

  function ask(key: string, refused = false): Promise<Route> {
    // Requests refused together share one refresh, apart from any ordinary ask already under way.
    const id = `${refused ? "refused:" : ""}${ownerOf(url, key)}`
    const pending = asking.get(id)
    if (pending) return pending
    const next: Promise<Route> = request(url, "/v1/auth/whoami", key, undefined, { fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs })
      .then(
        (answer) => apply(key, answer, refused),
        (error: unknown) => apply(key, undefined, refused, error instanceof BackendError ? error.status : undefined),
      )
      .finally(() => { if (asking.get(id) === next) asking.delete(id) })
    asking.set(id, next)
    return next
  }

  return {
    /** The route for this credential's workspace. An incomplete or "no plane" answer is asked again. */
    route(key: string): Promise<Route> {
      const entry = known.get(ownerOf(url, key))
      const complete = entry && entry.route.data && entry.route.control &&
        (entry.route.data !== entry.route.control || now() - entry.at < NO_PLANE_RECHECK_MS)
      if (entry && (complete || (!entry.route.retry && now() - entry.at < RECHECK_MS))) return Promise.resolve(entry.route)
      return ask(key)
    },
    /** A `whoami` answer the caller already has, so it is not asked twice. */
    learn: (key: string, answer: Record<string, unknown>) => apply(key, answer, false),
    /** `whoami` just failed for this caller: what is already known, without asking again. */
    unanswered: (key: string) => apply(key, undefined, false),
    /** The key is still rejected after a credential refresh. Not told before: the refresh usually fixes it. */
    reject: () => options.tell?.(REJECTED),
    /** 403 `workspace_on_data_plane`: read `whoami` once more. Nothing is resent here. */
    refused: (key: string) => ask(key, true),
    /** The last answer, for callers with no credential in hand. */
    current: (): Route => latest,
  }
}
