import { X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import tls from "node:tls"

/** PEM file with the private CA of a deployment or its proxy. */
export const CA_BUNDLE_ENV = "FORGEBENCH_CA_BUNDLE"

type Env = Record<string, string | undefined>
export type TrustOptions = { bun?: boolean; warn?: (message: string) => void }

const PEM = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g

function bundleCas(file: string | undefined, warn: (message: string) => void): string[] {
  if (!file) return []
  try {
    const found: string[] = readFileSync(file, "utf8").match(PEM) ?? []
    if (!found.length) throw new Error("it holds no PEM certificate")
    for (const pem of found) new X509Certificate(pem)
    return found
  } catch (error) {
    warn(`Forgebench: could not load ${CA_BUNDLE_ENV}=${file}: ${(error as Error).message}`)
    return []
  }
}

/**
 * Also trust the OS store and FORGEBENCH_CA_BUNDLE for this plugin's requests to `urls`: one address,
 * or a set of origins that is read on every request, so a data plane learned later can be added to it.
 * It only ever adds roots, so certificate and hostname checks stay on. Returns an undo.
 *
 * Bun's fetch takes roots per request, where `ca` replaces its list (so the runtime's
 * own are included). Node's fetch reads the process default instead.
 *
 * OpenCode sends model requests itself and does not come through here: for those it needs
 * NODE_EXTRA_CA_CERTS (or NODE_USE_SYSTEM_CA=1) set before it starts.
 */
export function installTrust(urls: string | ReadonlySet<string>, env: Env = process.env, { bun = process.versions.bun !== undefined, warn = console.warn }: TrustOptions = {}): () => void {
  const nothing = () => {}
  if (typeof tls.getCACertificates !== "function") {
    if (env[CA_BUNDLE_ENV]) warn(`Forgebench: this runtime cannot add ${CA_BUNDLE_ENV}; set NODE_EXTRA_CA_CERTS instead`)
    return nothing
  }
  const added = [...tls.getCACertificates("system"), ...bundleCas(env[CA_BUNDLE_ENV], warn)]
  if (!added.length) return nothing
  const defaults = tls.getCACertificates("default")
  const ca = [...new Set([...defaults, ...added])]
  if (!bun) {
    if (typeof tls.setDefaultCACertificates !== "function") {
      if (env[CA_BUNDLE_ENV]) warn(`Forgebench: this runtime cannot add ${CA_BUNDLE_ENV}; set NODE_EXTRA_CA_CERTS instead`)
      return nothing
    }
    tls.setDefaultCACertificates(ca)
    return () => tls.setDefaultCACertificates(defaults)
  }
  const origins = typeof urls === "string" ? new Set([new URL(urls).origin]) : urls
  const original = globalThis.fetch
  const ours = (input: unknown) => {
    try { return origins.has(new URL(input instanceof Request ? input.url : String(input)).origin) } catch { return false }
  }
  const wrapped = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      ours(input) ? original(input, { ...init, tls: { ca } } as RequestInit) : original(input, init),
    original,
  ) as typeof fetch
  globalThis.fetch = wrapped
  return () => { if (globalThis.fetch === wrapped) globalThis.fetch = original }
}
