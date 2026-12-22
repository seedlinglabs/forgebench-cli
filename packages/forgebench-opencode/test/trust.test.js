import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import tls from "node:tls"
import test, { after } from "node:test"

import { request } from "../dist/core/backend.js"
import { installTrust } from "../dist/core/trust.js"

const dir = mkdtempSync(join(tmpdir(), "fb-trust-"))
const openssl = (...args) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" })
writeFileSync(join(dir, "ca.cnf"), "[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=v3\n[dn]\nCN=Test Private CA\n[v3]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n")
writeFileSync(join(dir, "leaf.ext"), "subjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\nauthorityKeyIdentifier=keyid\n")
openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "30", "-config", "ca.cnf")
openssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=localhost")
openssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "30", "-extfile", "leaf.ext")
const bundle = join(dir, "ca.pem")
const servers = []
/** One server per test: a resumed TLS session with an earlier one would skip the chain check. */
async function deployment() {
  const server = createServer({ key: readFileSync(join(dir, "leaf.key")), cert: readFileSync(join(dir, "leaf.pem")) }, (req, res) => {
    res.writeHead(200, { "content-type": "application/json", connection: "close" })
    res.end('{"ok":true}')
  })
  await new Promise((resolve) => server.listen(0, resolve))
  servers.push(server)
  return `https://localhost:${server.address().port}`
}
const url = await deployment()
after(() => { for (const server of servers) server.close(); rmSync(dir, { recursive: true, force: true }) })
const cannotSetDefault = typeof tls.setDefaultCACertificates !== "function" && "this Node cannot add roots at run time"

test("a private CA deployment is refused without the bundle and reached with it", { skip: cannotSetDefault }, async () => {
  const origin = await deployment()
  const call = () => request(origin, "/v1/auth/whoami", "k")
  const none = installTrust(origin, {})
  await assert.rejects(call(), /fetch failed/)
  none()
  const before = tls.getCACertificates("default")
  const restore = installTrust(origin, { FORGEBENCH_CA_BUNDLE: bundle })
  assert.deepEqual(await call(), { ok: true })
  restore()
  // Not by calling again: a resumed session would still succeed.
  assert.deepEqual(tls.getCACertificates("default"), before)
})

test("an unreadable or empty bundle warns and leaves verification on", { skip: cannotSetDefault }, async () => {
  writeFileSync(join(dir, "empty.pem"), "not a certificate\n")
  for (const file of [join(dir, "missing.pem"), join(dir, "empty.pem")]) {
    const warnings = []
    const origin = await deployment()
    const restore = installTrust(origin, { FORGEBENCH_CA_BUNDLE: file }, { warn: (text) => warnings.push(text) })
    await assert.rejects(request(origin, "/v1/auth/whoami", "k"), /fetch failed/)
    restore()
    assert.match(warnings.join(" "), /FORGEBENCH_CA_BUNDLE/)
  }
})

test("on Bun the roots go on requests to the deployment only, beside the runtime's own", async () => {
  const seen = []
  const real = globalThis.fetch
  const stub = async (input, init) => { seen.push({ input: String(input?.url ?? input), init }); return new Response("{}") }
  globalThis.fetch = stub
  try {
    const restore = installTrust(url, { FORGEBENCH_CA_BUNDLE: bundle }, { bun: true })
    await globalThis.fetch(`${url}/v1/models`, { method: "GET" })
    await globalThis.fetch(new Request(`${url}/v1/sessions/meta`))
    await globalThis.fetch("https://models.example/api")
    restore()
    assert.equal(globalThis.fetch, stub)
  } finally { globalThis.fetch = real }
  const ours = readFileSync(bundle, "utf8").trim()
  for (const { init } of seen.slice(0, 2)) {
    assert.ok(init.tls.ca.includes(ours), "the bundle is trusted")
    assert.ok(init.tls.ca.length > tls.getCACertificates("default").length - 1, "the runtime's roots stay trusted")
    assert.equal(init.tls.rejectUnauthorized, undefined)
  }
  assert.equal(seen[0].init.method, "GET")
  assert.equal(seen[2].init, undefined)
})

test("nothing in the plugin turns verification off", () => {
  const source = readdirSync(new URL("../src", import.meta.url), { recursive: true })
    .filter((name) => name.endsWith(".ts"))
    .map((name) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8"))
    .join("\n")
  assert.doesNotMatch(source, /rejectUnauthorized|NODE_TLS_REJECT_UNAUTHORIZED|checkServerIdentity/)
})
