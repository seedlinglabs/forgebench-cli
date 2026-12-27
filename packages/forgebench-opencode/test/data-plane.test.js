// Two addresses (FB-2192): `url` is the control plane, the data plane keeps models and reports.
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import tls from "node:tls"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { setup } from "../dist/v2/plugin.js"
import { resolveCoreOptions } from "../dist/core/options.js"
import { createPlanes, RECHECK_MS } from "../dist/core/plane.js"
import { fakeConnection, fakeCtx, fakeStorage, installTripwire } from "./helpers.js"

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..")
const CP = "https://api.example.com"
const PLANE = "https://plane.corp.example"
const OTHER = "https://plane2.corp.example"
const KEY = "model-key-1"
const REPORT_KEY = "report-key-1"
const TASK = { connectionId: "123e4567-e89b-12d3-a456-426614174000", taskId: "ENG-123" }
const tripwire = installTripwire()
delete process.env.FORGEBENCH_DATA_PLANE_URL

const listed = (origin, extra = {}) => ({ data_plane: { origin, enforced: true, reason: null }, own_data_plane: false, control_origin: null, ...extra })
const NO_PLANE = { data_plane: null, own_data_plane: false, control_origin: null }
const OWN_PLANE = { own_data_plane: true, control_origin: CP }
const REFUSAL = () => Response.json({ error: { code: "workspace_on_data_plane", message: "This workspace runs on its own deployment.", data_plane_origin: PLANE } }, { status: 403 })

/** Every ForgeBench address at once: `world.whoami` is what whoami adds to the identity. */
function backend(world) {
  const calls = []
  const fetchImpl = async (input, init = {}) => {
    const target = new URL(input)
    const call = { origin: target.origin, method: init.method ?? "GET", path: target.pathname, auth: init.headers?.Authorization, body: init.body ? JSON.parse(init.body) : undefined }
    calls.push(call)
    const over = world.answer?.(call, world)
    if (over) return over
    if (call.path === "/v1/auth/whoami") {
      if (world.whoami === "down") throw new TypeError("fetch failed")
      return Response.json({ tenant_id: "tenant-1", identity_id: "person-1", ...(typeof world.whoami === "function" ? world.whoami(call) : world.whoami) })
    }
    if (call.path === "/v1/models") return Response.json({ data: [{ id: "live-model", kind: "chat" }] })
    if (call.path === "/v1/sessions/capture-policy") return Response.json({ effective: { mode: "local", revision: 2 } })
    if (call.path === "/v1/sessions/capture-policy/ack") return Response.json({ ok: true })
    if (call.path === "/v1/sessions/meta") return Response.json({ accepted: 1, capture_contract: 1 })
    if (call.path === "/v1/observations/batch") return Response.json({ accepted: call.body.observations.length, capture_contract: 1, receipt: { stored: call.body.observations.length, duplicates: 0 } })
    if (call.path === "/v1/sessions/value/task-declarations") return Response.json({ review_status: "pending" })
    if (call.path === "/v1/meta-harness/effective") return Response.json({ mode: "off", version: 1 })
    return Response.json({ detail: { error: "not_found" } }, { status: 404 })
  }
  return { calls, fetchImpl, at: (origin) => calls.filter((c) => c.origin === origin), to: (path) => calls.filter((c) => c.path === path) }
}

/** One plugin run over that backend, with a browser-style connection holding both keys. */
async function plugin({ options = {}, whoami = NO_PLANE, storage = fakeStorage(), providers, discoveryRetryMs, answer } = {}) {
  const world = { whoami, answer }
  const api = backend(world)
  const conn = fakeConnection({ type: "oauth", access: KEY, refresh: REPORT_KEY, metadata: { url: options.url ?? CP } })
  world.conn = conn
  const fake = fakeCtx({ url: CP, ...options }, { connection: conn.connection, storage, providers, sessions: { ses_1: { time: { created: 1_700_000_000_000, idle: 1_700_000_010_000 } } } })
  const events = []
  let wake
  fake.ctx.event.subscribe = ({ signal }) => (async function* () {
    signal.addEventListener("abort", () => wake?.())
    while (!signal.aborted) {
      if (events.length) yield events.shift()
      else await new Promise((resolve) => { wake = resolve })
    }
  })()
  const close = await setup(fake.ctx, { discoveryRetryMs, models: { fetchImpl: api.fetchImpl }, reporting: { fetchImpl: api.fetchImpl, autoRetry: false, context: async () => ({ repo: "forgebench" }) } })
  const hook = (name) => fake.reg.hooks.find((h) => h.name === name).cb
  const baseURL = () => fake.providers.get("forgebench").provider.settings.baseURL
  return {
    ...fake, world, api, conn, close, storage, baseURL,
    /** A native turn with one tool call, then wait for the reporting worker to go quiet. */
    async report(sessionID = "ses_1") {
      const before = fake.reg.toolHooks.find((h) => h.name === "execute.before")?.cb
      const after = fake.reg.toolHooks.find((h) => h.name === "execute.after")?.cb
      before?.({ tool: "bash", sessionID, id: "c1" })
      after?.({ tool: "bash", sessionID, id: "c1", status: "completed" })
      events.push({ type: "session.idle", data: { sessionID } })
      wake?.()
      for (let quiet = 0, seen = -1; quiet < 5; ) {
        await new Promise((resolve) => setTimeout(resolve, 10))
        if (api.calls.length === seen) quiet++
        else { quiet = 0; seen = api.calls.length }
      }
    },
    /** What OpenCode does for one model call: the physical request, or the error that stopped it. */
    async send(base = baseURL()) {
      const event = { model: { providerID: "forgebench" }, sessionID: "ses_1", request: new Request(`${base}/chat/completions`, { method: "POST", body: "PROMPT" }) }
      await hook("http.request")(event)
      return event.request
    },
    async refused(request) {
      const event = { model: { providerID: "forgebench" }, sessionID: "ses_1", request, response: REFUSAL() }
      await hook("http.response")(event)
      return { status: event.response.status, message: (await event.response.json()).error.message }
    },
    told: () => fake.reg.statuses.filter(Boolean).map((s) => s.message).join("\n"),
  }
}
const reportPaths = ["/v1/sessions/meta", "/v1/observations/batch", "/v1/sessions/capture-policy", "/v1/sessions/capture-policy/ack", "/v1/sessions/value/task-declarations"]
const reports = (api) => api.calls.filter((c) => reportPaths.includes(c.path))

test("dataPlaneUrl and FORGEBENCH_DATA_PLANE_URL are bare https origins; the option wins; a bad one fails closed", () => {
  const read = (options, env = {}) => resolveCoreOptions(options, env)
  assert.deepEqual(read({ dataPlaneUrl: `${PLANE}/` }).dataPlane, { url: PLANE, pinned: true })
  assert.deepEqual(read({}, { FORGEBENCH_DATA_PLANE_URL: PLANE }).dataPlane, { url: PLANE, pinned: false })
  assert.deepEqual(read({ dataPlaneUrl: PLANE }, { FORGEBENCH_DATA_PLANE_URL: OTHER }).dataPlane, { url: PLANE, pinned: true })
  assert.deepEqual(read({ dataPlaneUrl: "http://127.0.0.1:9000" }).dataPlane.url, "http://127.0.0.1:9000")
  assert.equal(read({}).dataPlane, undefined)
  for (const bad of ["http://plane.corp.example", `${PLANE}/v1`, `${PLANE}?a=1`, `${PLANE}#x`, "https://u:p@plane.corp.example", "https://*.corp.example", "nonsense"]) {
    assert.ok(read({ dataPlaneUrl: bad }).urlError, bad)
  }
})

test("a configured data plane gets models and reports; sign-in, MCP and capture policy stay on url", async (t) => {
  const warn = t.mock.method(console, "warn", () => {})
  const h = await plugin({ options: { dataPlaneUrl: PLANE, task: TASK }, whoami: listed(PLANE) })
  assert.equal(h.baseURL(), `${PLANE}/v1`)
  assert.equal((await h.send()).headers.get("authorization"), `Bearer ${KEY}`)
  await h.report()
  assert.deepEqual([...new Set(h.api.at(PLANE).map((c) => c.path))].sort(), ["/v1/models", "/v1/observations/batch", "/v1/sessions/meta"])
  assert.deepEqual([...new Set(h.api.at(CP).map((c) => c.path))].sort(), ["/v1/auth/whoami", "/v1/sessions/capture-policy", "/v1/sessions/capture-policy/ack"])
  assert.equal(h.reg.mcp[0].config.url, `${CP}/mcp`)
  // Session value has no home on a plane: skipped, not sent to either address.
  assert.equal(h.api.to("/v1/sessions/value/task-declarations").length, 0)
  await h.report("ses_2")
  assert.equal(warn.mock.calls.filter((c) => String(c.arguments[0]).includes("feature_not_on_data_plane")).length, 1, "one notice")
  await h.close()
})

test("the plane address is learned from whoami on url and kept for the next start", async () => {
  const storage = fakeStorage()
  const first = await plugin({ whoami: listed(PLANE), storage })
  assert.equal(first.baseURL(), `${PLANE}/v1`)
  await first.report()
  assert.equal(first.api.to("/v1/sessions/meta")[0].origin, PLANE)
  await first.close()
  // whoami cannot tell this time (the field is left out): the saved address holds.
  const next = await plugin({ whoami: { own_data_plane: false }, storage })
  assert.equal((await next.send()).url, `${PLANE}/v1/chat/completions`)
  assert.equal(next.api.to("/v1/models")[0].origin, PLANE)
  await next.close()
})

test("without a plane the requests are the old ones plus one whoami, and nothing is told", async () => {
  for (const whoami of [NO_PLANE, {}]) {
    const h = await plugin({ whoami })
    await h.send()
    await h.report()
    await h.send()
    assert.equal(h.baseURL(), `${CP}/v1`)
    assert.deepEqual([...new Set(h.api.calls.map((c) => c.origin))], [CP])
    const count = {}
    for (const call of h.api.calls) count[call.path] = (count[call.path] ?? 0) + 1
    // whoami: one for the model key is new; reporting already asked once per enqueue and once per drain.
    assert.deepEqual(count, {
      "/v1/auth/whoami": 4, "/v1/models": 1, "/v1/sessions/capture-policy": 1, "/v1/sessions/capture-policy/ack": 1,
      "/v1/sessions/meta": 1, "/v1/observations/batch": 1,
    })
    assert.equal(h.told(), "")
    await h.close()
  }
})

test("first start, three answers: no fields is an older server, null is no plane, only own_data_plane is unknown", async () => {
  for (const whoami of [{}, NO_PLANE]) {
    const h = await plugin({ whoami })
    assert.equal((await h.send()).url, `${CP}/v1/chat/completions`, JSON.stringify(whoami))
    await h.close()
  }
  const h = await plugin({ whoami: { own_data_plane: false } })
  await assert.rejects(h.send(), /Could not check where your workspace's data goes\. Nothing was sent/)
  await h.report()
  assert.ok(h.api.calls.every((c) => c.path === "/v1/auth/whoami"), "no catalog, no report, no capture policy")
  assert.equal(h.told(), "", "a passing failure is not a sign-in problem")
  // Retried on the next call, with no wait.
  h.world.whoami = NO_PLANE
  assert.equal((await h.send()).headers.get("authorization"), `Bearer ${KEY}`)
  await h.close()
})

test("an unknown answer at startup is retried on its own, and the catalog then comes from the plane", async () => {
  const h = await plugin({ whoami: { own_data_plane: false }, discoveryRetryMs: [20, 20, 20, 20] })
  assert.equal(h.api.to("/v1/models").length, 0)
  h.world.whoami = listed(PLANE)
  for (let n = 0; n < 100 && !h.api.to("/v1/models").length; n++) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(h.api.to("/v1/models")[0].origin, PLANE)
  assert.equal(h.baseURL(), `${PLANE}/v1`)
  await h.close()
})

const REJECTED = /Your ForgeBench key was rejected\. Connect again.*Nothing was sent/s
const rejectKey = (bad = KEY) => (call) => (call.path === "/v1/auth/whoami" && call.auth === `Bearer ${bad}` ? Response.json({ detail: "invalid key" }, { status: 401 }) : undefined)
/** The whole sign-in is refused: the model key and the reporting key. */
const rejectEvery = (call) => (call.path === "/v1/auth/whoami" ? Response.json({ detail: "invalid key" }, { status: 401 }) : undefined)
const prompts = (api) => api.calls.filter((c) => c.path === "/v1/models")

test("a rejected key sends nothing anywhere, with or without a saved plane, and says to connect again", async () => {
  const saved = fakeStorage()
  await (await plugin({ whoami: listed(PLANE), storage: saved })).close()
  // A key never seen here, on a machine that knows the workspace's plane.
  const known = fakeStorage()
  for (const [k, v] of saved.map) if (k.startsWith("plane:")) known.map.set(k, v)
  for (const [storage, options] of [[fakeStorage(), {}], [known, {}], [saved, {}], [fakeStorage(), { dataPlaneUrl: PLANE }]]) {
    const h = await plugin({ options, storage, whoami: listed(PLANE), answer: rejectEvery })
    await assert.rejects(h.send(`${CP}/v1`), REJECTED)
    await assert.rejects(h.send(), REJECTED)
    await h.report()
    assert.equal(prompts(h.api).length, 0)
    assert.deepEqual(reports(h.api), [])
    assert.match(h.told(), REJECTED)
    await h.close()
  }
})

test("a key rejected on a later check is held, and another key's answer does not revive it", async () => {
  let now = 0, bad
  const planes = createPlanes({ url: CP, store: fakeStorage(), now: () => now, fetchImpl: async (_, init) => (init.headers.Authorization === `Bearer ${bad}`
    ? new Response("{}", { status: 401 })
    : Response.json({ tenant_id: "tenant-1", ...NO_PLANE })) })
  assert.equal((await planes.route(KEY)).data, CP)
  bad = KEY
  now += 10 * 60_000
  assert.equal((await planes.route(KEY)).data, undefined)
  assert.equal((await planes.route("other-key")).data, CP)
  assert.equal((await planes.route(KEY)).data, undefined)
  await planes.unanswered(KEY)
  assert.equal((await planes.route(KEY)).data, undefined)
})

test("an expired browser sign-in that refreshes works unnoticed, at startup and on a send", async () => {
  const fresh = { type: "oauth", access: "model-key-2", refresh: REPORT_KEY, metadata: { url: CP } }
  const expire = (call, world) => {
    const out = rejectKey()(call)
    if (out) world.conn.state.credential = fresh
    return out
  }
  const start = await plugin({ answer: expire })
  assert.equal(prompts(start.api).at(-1).auth, "Bearer model-key-2")
  assert.equal((await start.send()).headers.get("authorization"), "Bearer model-key-2")
  assert.equal(start.told(), "")
  await start.close()
  const later = await plugin({ whoami: "down" })
  later.world.whoami = NO_PLANE
  later.world.answer = expire
  assert.equal((await later.send()).headers.get("authorization"), "Bearer model-key-2")
  assert.equal(later.told(), "")
  await later.close()
})

test("a hold saved by an earlier run is cleared once it is resolved", async () => {
  const storage = fakeStorage()
  await (await plugin({ whoami: listed(PLANE), storage })).close()
  const held = await plugin({ whoami: listed(OTHER), storage })
  await held.close()
  assert.ok(storage.map.get("data-plane-status"))
  const fixed = await plugin({ options: { dataPlaneUrl: OTHER }, whoami: listed(OTHER), storage })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(storage.map.get("data-plane-status"), null)
  assert.deepEqual(fixed.reg.statuses, [undefined])
  await fixed.close()
})

test("a saved plane address is kept through a failed lookup and an answer with no plane fields", async () => {
  const storage = fakeStorage()
  await (await plugin({ whoami: listed(PLANE), storage })).close()
  for (const whoami of [{ own_data_plane: false }, {}, "down"]) {
    const h = await plugin({ whoami, storage })
    assert.equal((await h.send()).url, `${PLANE}/v1/chat/completions`, JSON.stringify(whoami))
    await h.close()
  }
})

test("a lookup that fails after an answer changes nothing in the running plugin", async () => {
  const h = await plugin({ whoami: NO_PLANE })
  h.world.whoami = { own_data_plane: false }
  await h.report()
  assert.equal(h.api.to("/v1/sessions/meta")[0].origin, CP)
  assert.equal((await h.send()).url, `${CP}/v1/chat/completions`)
  await h.close()
})

test("nothing is reported while the plane question is unanswered", async () => {
  // Lookup failed server-side (field left out) or whoami unreachable: hold, never send to url.
  for (const whoami of [{ own_data_plane: false }, "down"]) {
    const h = await plugin({ whoami })
    await assert.rejects(h.send(), /Nothing was sent/)
    const asked = h.api.to("/v1/auth/whoami").length
    await h.report()
    assert.equal(h.api.to("/v1/auth/whoami").length - asked, 3, "one whoami per enqueue and drain, as before")
    assert.deepEqual(reports(h.api), [], JSON.stringify(whoami))
    assert.equal(h.api.to("/v1/models").length, 0)
    assert.ok([...h.storage.map.keys()].some((k) => k.startsWith("q:")), "queued, not dropped")
    // Answered later: the queued work goes to the plane, and only there.
    h.world.whoami = listed(PLANE)
    await h.report()
    assert.equal(h.api.to("/v1/sessions/meta")[0].origin, PLANE)
    await h.close()
  }
})

test("a plane with no usable address: nothing goes to either address and the user is told", async () => {
  for (const reason of ["address_missing", "address_invalid"]) {
    const h = await plugin({ whoami: { data_plane: { origin: null, enforced: true, reason }, own_data_plane: false } })
    await assert.rejects(h.send(), /its own ForgeBench deployment.*Nothing was sent/)
    await h.report()
    assert.equal(h.api.to("/v1/models").length, 0)
    assert.deepEqual(reports(h.api), [])
    assert.match(h.told(), /its own ForgeBench deployment/)
    await h.close()
  }
})

test("an address from whoami that is not a bare https origin is not used", async () => {
  for (const origin of ["http://plane.corp.example", `${PLANE}/path`, "http://127.0.0.1:9"]) {
    const h = await plugin({ whoami: listed(origin) })
    await assert.rejects(h.send(), /Nothing was sent/, origin)
    await h.report()
    assert.ok(h.api.calls.every((c) => c.origin === CP && c.path === "/v1/auth/whoami"), origin)
    await h.close()
  }
})

test("a changed plane address is held until the config confirms it", async () => {
  const storage = fakeStorage()
  const first = await plugin({ whoami: listed(PLANE), storage })
  await first.close()
  const changed = await plugin({ whoami: listed(OTHER), storage })
  await assert.rejects(changed.send(), /is now https:\/\/plane2\.corp\.example.*dataPlaneUrl/s)
  await changed.report()
  assert.ok(changed.api.calls.every((c) => c.origin === CP))
  assert.deepEqual(reports(changed.api), [])
  await changed.close()
  const confirmed = await plugin({ options: { dataPlaneUrl: OTHER }, whoami: listed(OTHER), storage })
  assert.equal((await confirmed.send()).headers.get("authorization"), `Bearer ${KEY}`)
  await confirmed.close()
})

test("a plane that disappears is held, and what was queued for it is never sent to url", async () => {
  const storage = fakeStorage()
  const first = await plugin({ whoami: listed(PLANE), storage })
  first.world.answer = (call) => (call.path === "/v1/sessions/meta" ? new Response("{}", { status: 503 }) : undefined)
  await first.report()
  await first.close()
  const gone = await plugin({ whoami: NO_PLANE, storage })
  await assert.rejects(gone.send(), /no longer lists a deployment/)
  await gone.report()
  assert.deepEqual(reports(gone.api), [])
  await gone.close()
  // Confirmed: models follow url, but the spool meant for the plane stays where it is.
  for (const [key, value] of storage.map) if (key.startsWith("q:")) storage.map.set(key, { ...value, notBefore: 0 })
  const confirmed = await plugin({ options: { dataPlaneUrl: CP }, whoami: NO_PLANE, storage })
  await confirmed.send()
  await confirmed.report("ses_2")
  assert.deepEqual(confirmed.api.to("/v1/sessions/meta").map((c) => c.body.sessions[0].session_id), ["ses_2"])
  assert.deepEqual(confirmed.api.to("/v1/observations/batch").map((c) => c.body.capture.session_id), ["ses_2"])
  await confirmed.close()
})

test("an admin-pinned dataPlaneUrl is never overridden: a mismatch sends nothing", async () => {
  const h = await plugin({ options: { dataPlaneUrl: PLANE }, whoami: listed(OTHER) })
  assert.equal(h.baseURL(), `${PLANE}/v1`)
  await assert.rejects(h.send(), /dataPlaneUrl is https:\/\/plane\.corp\.example, but ForgeBench lists https:\/\/plane2/)
  await h.report()
  assert.ok(h.api.calls.every((c) => c.origin === CP && c.path === "/v1/auth/whoami"))
  await h.close()
})

test("FORGEBENCH_DATA_PLANE_URL is used over what whoami lists, and an unreachable url does not move a configured plane", async () => {
  process.env.FORGEBENCH_DATA_PLANE_URL = PLANE
  try {
    const h = await plugin({ whoami: listed(OTHER) })
    assert.equal((await h.send()).url, `${PLANE}/v1/chat/completions`)
    await h.close()
    const offline = await plugin({ whoami: "down" })
    assert.equal((await offline.send()).headers.get("authorization"), `Bearer ${KEY}`)
    assert.equal(offline.api.to("/v1/models")[0].origin, PLANE)
    await offline.close()
  } finally { delete process.env.FORGEBENCH_DATA_PLANE_URL }
})

test("an unreachable data plane is never replaced by url", async () => {
  const h = await plugin({ options: { dataPlaneUrl: PLANE }, whoami: listed(PLANE) })
  h.world.answer = (call) => { if (call.origin === PLANE) throw new TypeError("fetch failed") }
  await h.report()
  assert.ok(h.api.at(CP).every((c) => !["/v1/models", "/v1/sessions/meta", "/v1/observations/batch"].includes(c.path)))
  await h.close()
})

test("a request still aimed at url after the plane is known is stopped, not sent", async () => {
  const h = await plugin({ whoami: listed(PLANE) })
  await assert.rejects(h.send(`${CP}/v1`), /goes to https:\/\/plane\.corp\.example\. Nothing was sent/)
  await h.close()
})

test("403 workspace_on_data_plane: whoami once, nothing resent, the user is told what to confirm", async () => {
  const h = await plugin()
  const request = await h.send()
  const asked = h.api.to("/v1/auth/whoami").length
  h.world.whoami = listed(PLANE)
  const before = h.api.calls.length
  // The title and the reply are refused together: one refresh between them.
  const [out] = await Promise.all([h.refused(request), h.refused(request)])
  assert.equal(h.api.to("/v1/auth/whoami").length, asked + 1)
  assert.deepEqual(h.api.calls.slice(before).map((c) => c.path), ["/v1/auth/whoami"])
  assert.equal(out.status, 403)
  assert.match(out.message, /runs on its own deployment\..*dataPlaneUrl to https:\/\/plane\.corp\.example/s)
  await assert.rejects(h.send(), /Nothing was sent/)
  await h.report()
  assert.deepEqual(reports(h.api), [])
  // The hold survives a restart: a refused address is never adopted silently.
  await h.close()
  const next = await plugin({ whoami: listed(PLANE), storage: h.storage })
  await assert.rejects(next.send(), /Nothing was sent/)
  await next.close()
})

test("a refused report is not sent again; whoami is read once and later reports are held", async () => {
  const h = await plugin()
  h.world.answer = (call) => {
    if (call.path !== "/v1/sessions/meta") return
    h.world.whoami = listed(PLANE)
    return REFUSAL()
  }
  await h.report()
  await h.report()
  assert.deepEqual(h.api.to("/v1/sessions/meta").map((c) => c.origin), [CP])
  assert.ok(h.api.at(PLANE).length === 0, "nothing went to the unconfirmed address")
  assert.match(h.told(), /is now https:\/\/plane\.corp\.example/)
  await h.close()
})

test("work queued while whoami was unanswered is still delivered when there is no plane", async () => {
  const h = await plugin({ whoami: "down" })
  await h.report()
  assert.deepEqual(reports(h.api), [])
  h.world.whoami = NO_PLANE
  for (const [key, value] of h.storage.map) if (key.startsWith("q:")) h.storage.map.set(key, { ...value, notBefore: 0 })
  await h.report()
  assert.ok(h.api.to("/v1/sessions/meta").length >= 1)
  assert.ok(![...h.storage.map.keys()].some((k) => k.startsWith("q:")))
  await h.close()
})

test("a config written by the CLI (url = the plane, mcpUrl = the control plane) keeps working", async () => {
  const h = await plugin({ options: { url: PLANE, mcpUrl: `${CP}/mcp` }, whoami: OWN_PLANE })
  assert.equal((await h.send()).url, `${PLANE}/v1/chat/completions`)
  await h.report()
  assert.equal(h.api.to("/v1/sessions/meta")[0].origin, PLANE)
  assert.equal(h.api.to("/v1/observations/batch")[0].origin, PLANE)
  assert.equal(h.api.to("/v1/sessions/capture-policy")[0].origin, CP)
  assert.equal(h.reg.mcp[0].config.url, `${CP}/mcp`)
  assert.equal(h.told(), "")
  await h.close()
})

test("url pointing at a plane: control_origin is named, and used only once the config confirms it", async () => {
  const h = await plugin({ options: { url: PLANE }, whoami: OWN_PLANE })
  assert.equal((await h.send()).headers.get("authorization"), `Bearer ${KEY}`, "models to the plane are fine")
  await h.report()
  assert.ok(h.api.calls.every((c) => c.origin === PLANE), "control_origin is not used unasked")
  assert.deepEqual(reports(h.api), [])
  assert.match(h.told(), /control plane is https:\/\/api\.example\.com.*set url to https:\/\/api\.example\.com and dataPlaneUrl to https:\/\/plane\.corp\.example/s)
  await h.close()
})

test("sign-in goes to the confirmed control plane and the credential stays keyed to the configured url", async () => {
  const world = { whoami: OWN_PLANE }
  const api = backend(world)
  const seen = []
  const startSignIn = async (input) => { seen.push(input); return { url: "u", promise: Promise.resolve({ access: "g", reportingKey: "r" }) } }
  const { ctx, reg } = fakeCtx({ url: PLANE, mcpUrl: `${CP}/mcp`, auth: "oauth" }, { connection: fakeConnection({ type: "key", key: KEY }).connection })
  await (await setup(ctx, { models: { fetchImpl: api.fetchImpl }, oauth: { startSignIn }, reporting: { autoRetry: false } }))()
  const credential = await (await reg.methods.find((m) => m.method.type === "oauth").authorize({})).callback
  assert.equal(seen[0].url, CP)
  assert.equal(credential.metadata.url, PLANE)
})

const contract = join(PKG, "../route-contract/routes.json")
test("every route the plugin calls goes to the side packages/route-contract names", { skip: !existsSync(contract) && "the public mirror ships without the route contract" }, async () => {
  const routes = JSON.parse(readFileSync(contract, "utf8")).routes
  const split = await plugin({ options: { dataPlaneUrl: PLANE, task: TASK, claudeAgentContext: true }, whoami: listed(PLANE) })
  await split.send()
  await split.report()
  const original = globalThis.fetch
  globalThis.fetch = split.api.fetchImpl
  try {
    await split.reg.hooks.find((h) => h.name === "context").cb({ sessionID: "ses_1", model: { providerID: "claude-agent" }, system: [], options: {} })
  } finally { globalThis.fetch = original }
  await split.close()
  assert.equal(split.api.to("/v1/meta-harness/effective").length, 1)
  const calls = [...split.api.calls, { origin: PLANE, method: "POST", path: "/v1/chat/completions" }]
  for (const call of calls) {
    const side = routes[`${call.method} ${call.path}`]
    assert.ok(side, `${call.method} ${call.path} is not in the contract`)
    assert.ok(side === "either" || side === (call.origin === PLANE ? "data" : "control"), `${call.method} ${call.path} is ${side}, sent to ${call.origin}`)
  }
  // Sign-in and MCP are built from `url`; session value is `not_on_plane` and is not sent with a plane.
  for (const route of ["GET /v1/auth/oidc/login", "POST /v1/auth/cli/exchange", "POST /v1/auth/cli/inference/options", "POST /v1/auth/cli/inference/redeem", "POST /mcp"]) assert.equal(routes[route], "control", route)
  for (const route of ["POST /v1/sessions/value/task-declarations", "POST /v1/sessions/value/task-validation"]) assert.equal(routes[route], "not_on_plane", route)
  // A new literal route in the source must be added above.
  const source = readdirSync(join(PKG, "src"), { recursive: true }).filter((f) => f.endsWith(".ts")).map((f) => readFileSync(join(PKG, "src", f), "utf8")).join("\n")
  const literal = new Set([...source.matchAll(/["`}](\/v1\/[a-z][a-z/-]*)/g)].map((m) => m[1].replace(/\/$/, "")))
  const covered = new Set([...calls.map((c) => c.path), "/v1/auth/oidc/login", "/v1/auth/cli/exchange", "/v1/auth/cli/inference/options", "/v1/auth/cli/inference/redeem", "/v1/sessions/value/task-declarations", "/v1/sessions/value/task-validation"])
  assert.deepEqual([...literal].filter((path) => !covered.has(path)), [])
})

test("dataPlaneUrl naming url never sends a plane workspace's data there, and url is never saved as its address", async () => {
  const missing = { data_plane: { origin: null, enforced: true, reason: "address_missing" }, own_data_plane: false }
  const savedOrigins = (storage) => [...storage.map].filter(([k]) => k.startsWith("plane:")).map(([, v]) => v.origin)
  for (const [from, whoami] of [["option", listed(PLANE)], ["option", missing], ["env", listed(PLANE)], ["env", missing]]) {
    if (from === "env") process.env.FORGEBENCH_DATA_PLANE_URL = CP
    try {
      const h = await plugin({ options: from === "option" ? { dataPlaneUrl: CP } : {}, whoami })
      await assert.rejects(h.send(), /is url.*Nothing was sent/s, from)
      await h.report()
      assert.equal(h.api.to("/v1/models").length, 0)
      assert.deepEqual(reports(h.api), [])
      assert.ok(!savedOrigins(h.storage).includes(CP))
      await h.close()
    } finally { delete process.env.FORGEBENCH_DATA_PLANE_URL }
  }
})

test("url left saved as the plane address by an earlier run is ignored; a saved plane is not replaced by url", async () => {
  const storage = fakeStorage()
  await (await plugin({ whoami: listed(PLANE), storage })).close()
  const key = [...storage.map.keys()].find((k) => k.startsWith("plane:"))
  storage.map.set(key, { origin: CP })
  const h = await plugin({ whoami: "down", storage })
  await assert.rejects(h.send(), /Nothing was sent/)
  await h.close()
  // Offline with dataPlaneUrl=url: the confirmation has no answer to apply to yet.
  storage.map.set(key, { origin: PLANE })
  const offline = await plugin({ options: { dataPlaneUrl: CP }, whoami: "down", storage })
  assert.equal(offline.api.at(CP).filter((c) => c.path === "/v1/models").length, 0)
  await assert.rejects(offline.send(`${CP}/v1`), /Nothing was sent/)
  await offline.close()
})

test("a removed plane is confirmed with dataPlaneUrl=url, and the message says to remove it afterwards", async () => {
  const storage = fakeStorage()
  await (await plugin({ whoami: listed(PLANE), storage })).close()
  const gone = await plugin({ whoami: NO_PLANE, storage })
  await assert.rejects(gone.send(), /set dataPlaneUrl to https:\/\/api\.example\.com, restart OpenCode, then remove it/)
  await gone.close()
})

test("a no-plane answer is asked again after a few minutes; an unknown answer keeps the route", async () => {
  let now = 0, whoami = NO_PLANE, asked = 0
  const planes = createPlanes({ url: CP, store: fakeStorage(), now: () => now, fetchImpl: async () => {
    asked++
    if (whoami === "down") throw new TypeError("fetch failed")
    return Response.json({ tenant_id: "tenant-1", ...whoami })
  } })
  assert.equal((await planes.route(KEY)).data, CP)
  now += RECHECK_MS
  assert.equal((await planes.route(KEY)).data, CP)
  assert.equal(asked, 1, "not on every request")
  now += 10 * 60_000
  whoami = "down"
  assert.equal((await planes.route(KEY)).data, CP)
  assert.equal((await planes.route(KEY)).data, CP)
  assert.equal(asked, 2)
  now += 10 * 60_000
  whoami = listed(PLANE)
  assert.equal((await planes.route(KEY)).data, PLANE)
})

test("without a usable key nothing is sent, to url or anywhere", async () => {
  const storage = fakeStorage()
  await (await plugin({ whoami: listed(PLANE), storage })).close()
  for (const store of [storage, fakeStorage()]) {
    const api = backend({ whoami: listed(PLANE) })
    const { ctx, reg, providers } = fakeCtx({ url: CP, models: ["gpt-5"] }, { storage: store })
    const close = await setup(ctx, { models: { fetchImpl: api.fetchImpl }, reporting: { fetchImpl: api.fetchImpl, autoRetry: false } })
    const event = { model: { providerID: "forgebench" }, sessionID: "ses_1", request: new Request(`${providers.get("forgebench").provider.settings.baseURL}/chat/completions`, { method: "POST", body: "PROMPT" }) }
    await assert.rejects(reg.hooks.find((h) => h.name === "http.request").cb(event), /Connect Forgebench first.*Nothing was sent/s)
    await close?.()
  }
})

test("a 403 from whoami is not a rejected key: nothing is sent", async () => {
  const h = await plugin({ answer: (call) => (call.path === "/v1/auth/whoami" ? new Response("<html>blocked</html>", { status: 403 }) : undefined) })
  await assert.rejects(h.send(`${CP}/v1`), /Nothing was sent/)
  await h.report()
  assert.ok(h.api.calls.every((c) => c.path === "/v1/auth/whoami"))
  await h.close()
})

test("url = a plane with no whoami route, mcpUrl = the control plane: models work, no reports", async () => {
  const answer = (call) => (call.path === "/v1/auth/whoami" ? Response.json({ detail: "Not Found" }, { status: 404 }) : undefined)
  const h = await plugin({ options: { url: PLANE, mcpUrl: `${CP}/mcp` }, answer })
  assert.equal((await h.send()).headers.get("authorization"), `Bearer ${KEY}`)
  await h.report()
  assert.equal((await h.send()).url, `${PLANE}/v1/chat/completions`)
  assert.equal(h.api.to("/v1/models")[0].origin, PLANE)
  assert.deepEqual(reports(h.api), [])
  assert.equal(h.told(), "")
  await h.close()
  // Without mcpUrl naming another origin, a 404 says nothing about where the data goes.
  for (const options of [{}, { mcpUrl: `${CP}/mcp` }]) {
    const plain = await plugin({ options, answer })
    await assert.rejects(plain.send(), /Nothing was sent/)
    await plain.close()
  }
})

test("a no-plane answer that was already in flight does not clear the hold after a refusal", async () => {
  for (const together of [false, true]) {
    const planes = createPlanes({ url: CP, store: fakeStorage(), fetchImpl: async () => Response.json({ tenant_id: "tenant-1", ...listed(PLANE) }) })
    const stale = { tenant_id: "tenant-1", ...NO_PLANE }
    await planes.learn(KEY, stale)
    if (together) await Promise.all([planes.learn(KEY, stale), planes.refused(KEY), planes.learn(KEY, stale)])
    else {
      await planes.refused(KEY)
      await planes.learn(KEY, stale)
    }
    assert.equal((await planes.route(KEY)).data, undefined, String(together))
    assert.equal(planes.current().data, undefined, String(together))
  }
  // A refusal whose own lookup still says "no plane" is held too.
  // So is one that says the plane has no address, followed by a late "no plane".
  const bare = createPlanes({ url: CP, store: fakeStorage(), fetchImpl: async () => Response.json({ tenant_id: "tenant-1", data_plane: { origin: null, reason: "address_missing" }, own_data_plane: false }) })
  await bare.refused(KEY)
  await bare.learn(KEY, { tenant_id: "tenant-1", ...NO_PLANE })
  assert.equal(bare.current().data, undefined)
  const planes = createPlanes({ url: CP, store: fakeStorage(), fetchImpl: async () => Response.json({ tenant_id: "tenant-1", ...NO_PLANE }) })
  await planes.route(KEY)
  const route = await planes.refused(KEY)
  assert.deepEqual([route.data, /set dataPlaneUrl to/.test(route.why)], [undefined, true])
})

test("on Bun the private CA is applied to the data plane too, configured or learned from whoami", { skip: typeof tls.getCACertificates !== "function" && "this Node cannot list roots" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fb-ca-"))
  writeFileSync(join(dir, "ca.pem"), tls.rootCertificates[0])
  const real = globalThis.fetch
  process.env.FORGEBENCH_CA_BUNDLE = join(dir, "ca.pem")
  Object.defineProperty(process.versions, "bun", { value: "1.0.0", configurable: true })
  t.after(() => { delete process.versions.bun; delete process.env.FORGEBENCH_CA_BUNDLE; globalThis.fetch = real; rmSync(dir, { recursive: true, force: true }) })
  for (const options of [{}, { dataPlaneUrl: PLANE }]) {
    const api = backend({ whoami: listed(PLANE) })
    const seen = []
    globalThis.fetch = (input, init) => { seen.push({ origin: new URL(input).origin, ca: Boolean(init?.tls?.ca) }); return api.fetchImpl(input, init) }
    const { ctx } = fakeCtx({ url: CP, ...options }, { connection: fakeConnection({ type: "key", key: KEY }).connection })
    const close = await setup(ctx, { reporting: { autoRetry: false } })
    await close?.()
    assert.ok(seen.some((c) => c.origin === PLANE), "the catalog comes from the plane")
    assert.deepEqual(seen.filter((c) => !c.ca), [], JSON.stringify(options))
    seen.length = 0
    await globalThis.fetch("https://models.example/api")
    assert.equal(seen[0].ca, false, "no other origin gets it")
  }
})

test("the plugin never invoked a forgebench executable during this file", () => {
  assert.equal(tripwire.calls(), "")
  tripwire.restore()
})
