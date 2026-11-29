import type { IncomingMessage } from 'node:http'
import { BlockList, isIPv6 } from 'node:net'

/**
 * Which socket peers count as your proxy: `'loopback'` (127.0.0.0/8, ::1),
 * `'private'` (loopback plus 10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7),
 * or a list of addresses and CIDR ranges such as `['10.0.0.0/8']`.
 */
export type TrustProxyFrom = 'loopback' | 'private' | string | string[]

/**
 * - `false`: socket address only.
 * - `true`: every hop is a proxy that overwrites forwarding headers.
 * - `N`: the N closest hops are proxies.
 * - `'cloudflare'`: `CF-Connecting-IP`, only from a Cloudflare address.
 * - `{ header }`: one named header set by your own proxy, e.g. `x-real-ip`.
 * - `{ hops, from }`: the `hops` closest hops are proxies (default 1), and
 *   forwarding headers count only when the socket peer is in `from`. A caller
 *   reaching the port directly gets its own address, whatever it sends.
 *   `from` also works with `{ header }`.
 */
export type TrustProxy =
  | boolean
  | number
  | 'cloudflare'
  | { header: string; from?: TrustProxyFrom }
  | { hops?: number; from: TrustProxyFrom }

export function normalizeIp(ip: string): string {
  if (ip.startsWith('::ffff:')) {
    return ip.substring(7)
  }
  if (ip === '::1') {
    return '127.0.0.1'
  }
  return ip
}

export function isProxyTrusted(trustProxy: TrustProxy | undefined): boolean {
  return Boolean(trustProxy)
}

const LOOPBACK_RANGES = ['127.0.0.0/8', '::1/128']

/** The `from` list as a BlockList, built once per config object. */
const peerLists = new WeakMap<object, BlockList>()
function peerListOf(trustProxy: object, from: TrustProxyFrom): BlockList {
  let list = peerLists.get(trustProxy)
  if (list) return list
  const entries = Array.isArray(from) ? from : [from]
  const ranges: string[] = []
  for (const entry of entries) {
    if (entry === 'loopback') ranges.push(...LOOPBACK_RANGES)
    else if (entry === 'private') ranges.push(...PRIVATE_RANGES)
    else
      ranges.push(
        entry.includes('/') ? entry : `${entry}/${isIPv6(entry) ? 128 : 32}`
      )
  }
  try {
    list = blockListOf(ranges)
  } catch {
    throw new Error(
      `[ExisJS] trustProxy.from has an entry that isn't an address or range: ${JSON.stringify(from)}. ` +
        "Use 'loopback', 'private', or addresses and CIDR ranges such as ['10.0.0.0/8']."
    )
  }
  peerLists.set(trustProxy, list)
  return list
}

/** `false` when `trustProxy` names its proxies (`from`) and this peer isn't one of them. */
function peerIsTrusted(peer: string, trustProxy: TrustProxy): boolean {
  if (typeof trustProxy !== 'object' || trustProxy.from === undefined) {
    return true
  }
  return inList(peerListOf(trustProxy, trustProxy.from), peer)
}

/** Checks a `trustProxy` value at startup, so a bad one fails there and not on a request. */
export function validateTrustProxy(trustProxy: TrustProxy | undefined): void {
  if (typeof trustProxy !== 'object' || trustProxy === null) return
  if ('hops' in trustProxy && trustProxy.hops !== undefined) {
    if (!Number.isInteger(trustProxy.hops) || trustProxy.hops < 1) {
      throw new Error(
        `[ExisJS] trustProxy.hops must be a whole number of proxies, 1 or more (got ${JSON.stringify(trustProxy.hops)}).`
      )
    }
  }
  if (!('header' in trustProxy) && trustProxy.from === undefined) {
    throw new Error(
      "[ExisJS] trustProxy as an object needs `from` (which peers are your proxy, such as 'loopback') or `header`."
    )
  }
  if (trustProxy.from !== undefined) peerListOf(trustProxy, trustProxy.from)
}

/**
 * Reads `EXIS_TRUST_PROXY`, then `TRUST_PROXY`. Only explicit values count:
 * a number of proxies, `cloudflare`, or `false`/`0`. `true` is refused: it
 * trusts every hop, so any client could choose its own `req.ip`; set
 * `trustProxy: true` in `exis.config.ts` if that is really meant.
 */
export function trustProxyFromEnv(
  env: NodeJS.ProcessEnv = process.env
): { value: TrustProxy; name: string } | undefined {
  for (const name of ['EXIS_TRUST_PROXY', 'TRUST_PROXY']) {
    const raw = env[name]?.trim()
    if (raw === undefined || raw === '') continue
    const lower = raw.toLowerCase()
    if (lower === 'false' || raw === '0') return { value: false, name }
    if (lower === 'cloudflare') return { value: 'cloudflare', name }
    if (/^\d+$/.test(raw)) return { value: Number(raw), name }
    throw new Error(
      `[ExisJS] ${name}=${raw.length > 40 ? raw.slice(0, 40) + '…' : raw} is not a trustProxy value. ` +
        `Set the number of proxies in front of the app (for example ${name}=1), or ${name}=cloudflare. ` +
        (lower === 'true'
          ? "'true' would trust every hop, so any client could choose its own IP address; set trustProxy: true in exis.config.ts if you really mean that."
          : 'Or set trustProxy in exis.config.ts.')
    )
  }
  return undefined
}

/**
 * The trustProxy the app runs with. A value set in the config always wins;
 * the environment is read only when the config leaves it out.
 */
export function resolveTrustProxySetting(
  configured: TrustProxy | undefined,
  env: NodeJS.ProcessEnv = process.env
): {
  value: TrustProxy
  /** The environment variable the value came from */
  fromEnv?: string
  /** An environment variable that was ignored because the config differs */
  ignoredEnv?: string
} {
  if (configured !== undefined && configured !== null) {
    validateTrustProxy(configured)
    let fromEnv: { value: TrustProxy; name: string } | undefined
    let ignored: string | undefined
    try {
      fromEnv = trustProxyFromEnv(env)
    } catch {
      ignored = env.EXIS_TRUST_PROXY?.trim()
        ? 'EXIS_TRUST_PROXY'
        : 'TRUST_PROXY'
    }
    if (
      fromEnv &&
      JSON.stringify(fromEnv.value) !== JSON.stringify(configured)
    ) {
      ignored = fromEnv.name
    }
    return ignored
      ? { value: configured, ignoredEnv: ignored }
      : { value: configured }
  }
  const fromEnv = trustProxyFromEnv(env)
  if (fromEnv) return { value: fromEnv.value, fromEnv: fromEnv.name }
  return { value: false }
}

function firstHeader(val: string | string[] | undefined): string | undefined {
  const v = Array.isArray(val) ? val[0] : val
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  return t === '' ? undefined : t
}

// Cloudflare's published ranges (https://www.cloudflare.com/ips/), checked
// 2026-10-22. shortcut: fixed list, fetch it at start if Cloudflare changes it often
const CLOUDFLARE_RANGES = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
]
// A proxy on the same machine or network (Traefik, nginx, a load balancer)
const PRIVATE_RANGES = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '127.0.0.0/8',
  '100.64.0.0/10',
  'fc00::/7',
  '::1/128',
]

function blockListOf(ranges: string[]): BlockList {
  const list = new BlockList()
  for (const range of ranges) {
    const [net, bits] = range.split('/')
    list.addSubnet(net, Number(bits), isIPv6(net) ? 'ipv6' : 'ipv4')
  }
  return list
}

let cloudflare: BlockList | undefined
let privateNets: BlockList | undefined
function inList(list: BlockList, ip: string): boolean {
  try {
    return list.check(ip, isIPv6(ip) ? 'ipv6' : 'ipv4')
  } catch {
    return false // not an IP address
  }
}

/**
 * True when the request reached us from Cloudflare: directly, or through a
 * local proxy (a private socket peer) whose last X-Forwarded-For hop is
 * Cloudflare. A client connecting directly can't pass, whatever it sends.
 */
function fromCloudflare(
  peer: string,
  xForwardedFor: string | string[] | undefined
): boolean {
  cloudflare ??= blockListOf(CLOUDFLARE_RANGES)
  if (inList(cloudflare, peer)) return true
  privateNets ??= blockListOf(PRIVATE_RANGES)
  if (!xForwardedFor || !inList(privateNets, peer)) return false
  const hops = (
    Array.isArray(xForwardedFor) ? xForwardedFor.join(',') : xForwardedFor
  ).split(',')
  return inList(cloudflare, normalizeIp(hops[hops.length - 1].trim()))
}

/**
 * Resolves the client IP.
 *
 * - `trustProxy: false` -> socket address only.
 * - `trustProxy: true`  -> trust every hop: CF-Connecting-IP, else the
 *   left-most X-Forwarded-For entry. Only safe when every request passes
 *   through a proxy that overwrites these headers.
 * - `trustProxy: N`     -> trust the N closest hops, counting the socket peer
 *   (Express semantics). The client is the entry N steps back from the
 *   socket, so values a client prepends to X-Forwarded-For are ignored.
 *   CDN headers are not consulted, since any client can send them.
 * - `trustProxy: 'cloudflare'` -> CF-Connecting-IP, only when the request
 *   came from a Cloudflare address; otherwise the socket address.
 * - `trustProxy: { header }` -> that header, else the socket address.
 */
export function resolveIps(
  raw: IncomingMessage,
  trustProxy: TrustProxy
): { ips: string[]; ip: string } {
  const rawRemote = raw.socket?.remoteAddress ?? '127.0.0.1'
  const remoteAddress = normalizeIp(rawRemote)

  if (
    !isProxyTrusted(trustProxy) ||
    // A caller reaching the port directly, not through the named proxies
    !peerIsTrusted(remoteAddress, trustProxy)
  ) {
    return { ips: [], ip: remoteAddress }
  }

  if (
    trustProxy === 'cloudflare' ||
    (typeof trustProxy === 'object' && 'header' in trustProxy)
  ) {
    let value: string | undefined
    if (trustProxy === 'cloudflare') {
      if (fromCloudflare(remoteAddress, raw.headers['x-forwarded-for'])) {
        value = firstHeader(raw.headers['cf-connecting-ip'])
      }
    } else {
      value = firstHeader(raw.headers[trustProxy.header.toLowerCase()])
    }
    if (!value) return { ips: [], ip: remoteAddress }
    const ip = normalizeIp(value)
    return { ips: [ip], ip }
  }

  const hops =
    typeof trustProxy === 'number' && trustProxy > 0
      ? trustProxy
      : typeof trustProxy === 'object'
        ? (trustProxy.hops ?? 1)
        : Infinity

  if (hops === Infinity) {
    // True-Client-IP, X-Real-IP and X-Client-IP are not read: any client can
    // send them, and only { header } says your proxy sets one
    const direct = firstHeader(raw.headers['cf-connecting-ip'])
    if (direct) {
      const ip = normalizeIp(direct)
      return { ips: [ip], ip }
    }
  }

  const xForwardedFor = raw.headers['x-forwarded-for']
  if (!xForwardedFor) return { ips: [], ip: remoteAddress }

  const rawVal = Array.isArray(xForwardedFor)
    ? xForwardedFor.join(',')
    : xForwardedFor
  const forwarded: string[] = []
  for (const part of rawVal.split(',')) {
    const t = part.trim()
    if (t !== '') forwarded.push(normalizeIp(t))
  }
  if (forwarded.length === 0) return { ips: [], ip: remoteAddress }

  if (hops === Infinity) {
    return { ips: forwarded, ip: forwarded[0] }
  }

  // Full chain as seen from the server: [...forwarded, socketPeer].
  // Trusting N hops means the client sits at index (length - 1 - N).
  const chainLen = forwarded.length + 1
  const clientIdx = Math.max(0, chainLen - 1 - hops)
  const ips = forwarded.slice(clientIdx)
  return { ips, ip: forwarded[clientIdx] }
}

export function resolveProtocol(
  raw: IncomingMessage,
  trustProxy: TrustProxy
): string {
  const isTrusted = isProxyTrusted(trustProxy)

  const connection = raw.socket as import('node:net').Socket & {
    encrypted?: boolean
  }
  const isTls = connection?.encrypted || false
  let protocol = isTls ? 'https' : 'http'

  if (isTrusted && forwardedHeadersAllowed(raw, trustProxy)) {
    const cfVisitor = raw.headers['cf-visitor']
    if (typeof cfVisitor === 'string') {
      try {
        const scheme = JSON.parse(cfVisitor).scheme
        if (KNOWN_PROTOCOL.test(scheme)) return scheme
      } catch {
        // ignore
      }
    }

    const xForwardedProto = raw.headers['x-forwarded-proto']
    if (xForwardedProto) {
      const rawProto = Array.isArray(xForwardedProto)
        ? xForwardedProto.join(',')
        : xForwardedProto
      const forwarded = rawProto.split(',')[0].trim().toLowerCase()
      if (KNOWN_PROTOCOL.test(forwarded)) protocol = forwarded
    }
  }
  return protocol
}

const KNOWN_PROTOCOL = /^(https?|wss?)$/
const HOST_VALUE = /^[a-z0-9.\-_]+(:\d+)?$|^\[[0-9a-f:.]+\](:\d+)?$/i

// 'cloudflare' promises only that Cloudflare is trusted: a client connecting
// directly must not be able to choose the host or protocol the app sees
function forwardedHeadersAllowed(
  raw: IncomingMessage,
  trustProxy: TrustProxy
): boolean {
  if (trustProxy !== 'cloudflare' && typeof trustProxy !== 'object') return true
  const peer = normalizeIp(raw.socket?.remoteAddress ?? '127.0.0.1')
  if (trustProxy === 'cloudflare') {
    return fromCloudflare(peer, raw.headers['x-forwarded-for'])
  }
  return peerIsTrusted(peer, trustProxy)
}

/** The host the client asked for, with its port: X-Forwarded-Host behind a trusted proxy. */
export function resolveHost(
  raw: IncomingMessage,
  trustProxy: TrustProxy
): string {
  const forwarded =
    isProxyTrusted(trustProxy) && forwardedHeadersAllowed(raw, trustProxy)
      ? firstHeader(raw.headers['x-forwarded-host'])
      : undefined
  // A chain of proxies can list several hosts; the first is the client's
  const first = forwarded?.split(',')[0].trim()
  // Apps build links and redirects from this, so it must look like a host
  if (first && HOST_VALUE.test(first)) return first
  // HTTP/2 names the host in :authority, and a client can add its own Host
  return (raw.headers[':authority'] as string) || raw.headers.host || ''
}

export function resolveHostname(
  raw: IncomingMessage,
  trustProxy: TrustProxy
): string {
  const host = resolveHost(raw, trustProxy)

  // IPv6 can have colons, so look for port after bracket or last colon
  const offset = host[0] === '[' ? host.indexOf(']') + 1 : 0
  const index = host.indexOf(':', offset)
  return index !== -1 ? host.substring(0, index) : host
}
