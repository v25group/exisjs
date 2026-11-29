import { IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import { describe, expect, it } from '../src/testing'
import {
  resolveIps,
  resolveHost,
  resolveProtocol,
  resolveTrustProxySetting,
  trustProxyFromEnv,
  validateTrustProxy,
  type TrustProxy,
} from '../src/server/helpers/ip'
import { App } from '../src/server/app'

function raw(remoteAddress: string, headers: Record<string, string> = {}) {
  const socket = new Socket()
  Object.defineProperty(socket, 'remoteAddress', { value: remoteAddress })
  const req = new IncomingMessage(socket)
  req.headers = headers
  return req
}

const spoofed = {
  'x-forwarded-for': '6.6.6.6',
  'x-forwarded-proto': 'https',
  'x-forwarded-host': 'evil.example',
  host: 'api.local:4000',
}

describe('trustProxy from the environment (B63)', () => {
  it('refuses TRUST_PROXY=true instead of trusting every hop', () => {
    expect(() => trustProxyFromEnv({ TRUST_PROXY: 'true' })).toThrow(
      /TRUST_PROXY=true is not a trustProxy value/
    )
    expect(() => trustProxyFromEnv({ EXIS_TRUST_PROXY: 'yes please' })).toThrow(
      /EXIS_TRUST_PROXY=yes please is not a trustProxy value/
    )
  })

  it('accepts a number of proxies, cloudflare, or false', () => {
    expect(trustProxyFromEnv({ TRUST_PROXY: '1' })).toEqual({
      value: 1,
      name: 'TRUST_PROXY',
    })
    expect(trustProxyFromEnv({ TRUST_PROXY: 'Cloudflare' })?.value).toBe(
      'cloudflare'
    )
    expect(trustProxyFromEnv({ TRUST_PROXY: 'false' })?.value).toBe(false)
    expect(trustProxyFromEnv({ TRUST_PROXY: ' ' })).toBeUndefined()
    // EXIS_ wins over the plain name
    expect(
      trustProxyFromEnv({ TRUST_PROXY: '2', EXIS_TRUST_PROXY: '1' })?.name
    ).toBe('EXIS_TRUST_PROXY')
  })

  it('never lets the environment override the config', () => {
    // The V25 Tracker case: the config said false (NaN || false), the
    // environment said true, and every hop was trusted
    const r = resolveTrustProxySetting(false, { TRUST_PROXY: 'true' })
    expect(r.value).toBe(false)
    expect(r.ignoredEnv).toBe('TRUST_PROXY')

    const same = resolveTrustProxySetting(1, { TRUST_PROXY: '1' })
    expect(same).toEqual({ value: 1 })
  })

  it('uses the environment only when the config leaves trustProxy out', () => {
    expect(resolveTrustProxySetting(undefined, { TRUST_PROXY: '1' })).toEqual({
      value: 1,
      fromEnv: 'TRUST_PROXY',
    })
    expect(resolveTrustProxySetting(undefined, {})).toEqual({ value: false })
  })

  it('applies to the app: TRUST_PROXY=true no longer makes req.ip spoofable', () => {
    const before = process.env.TRUST_PROXY
    process.env.TRUST_PROXY = 'true'
    try {
      expect(() => new App({ env: 'test' })).toThrow(/TRUST_PROXY=true/)
      const app = new App({ env: 'test', trustProxy: false })
      expect(app.options.trustProxy).toBe(false)
      expect(resolveIps(raw('203.0.113.9', spoofed), false).ip).toBe(
        '203.0.113.9'
      )
    } finally {
      if (before === undefined) delete process.env.TRUST_PROXY
      else process.env.TRUST_PROXY = before
    }
  })
})

describe('trustProxy: { hops, from } (P12)', () => {
  const loopback: TrustProxy = { hops: 1, from: 'loopback' }

  it('reads X-Forwarded-For only from the named proxy', () => {
    const viaProxy = resolveIps(
      raw('127.0.0.1', { 'x-forwarded-for': '6.6.6.6, 198.51.100.7' }),
      loopback
    )
    expect(viaProxy.ip).toBe('198.51.100.7')

    // Reaching the port directly: its own header is ignored
    const direct = resolveIps(raw('203.0.113.9', spoofed), loopback)
    expect(direct.ip).toBe('203.0.113.9')
    expect(direct.ips).toEqual([])
  })

  it('ignores forwarded host and protocol from a direct caller', () => {
    expect(resolveHost(raw('203.0.113.9', spoofed), loopback)).toBe(
      'api.local:4000'
    )
    expect(resolveProtocol(raw('203.0.113.9', spoofed), loopback)).toBe('http')
    expect(resolveHost(raw('127.0.0.1', spoofed), loopback)).toBe(
      'evil.example'
    )
  })

  it('accepts ranges and addresses, and works with { header }', () => {
    const ranges: TrustProxy = { from: ['10.0.0.0/8', '192.0.2.5'] }
    expect(resolveIps(raw('10.1.2.3', spoofed), ranges).ip).toBe('6.6.6.6')
    expect(resolveIps(raw('192.0.2.5', spoofed), ranges).ip).toBe('6.6.6.6')
    expect(resolveIps(raw('192.0.2.6', spoofed), ranges).ip).toBe('192.0.2.6')

    const header: TrustProxy = { header: 'x-real-ip', from: 'private' }
    expect(
      resolveIps(raw('192.168.1.2', { 'x-real-ip': '198.51.100.1' }), header).ip
    ).toBe('198.51.100.1')
    expect(
      resolveIps(raw('8.8.8.8', { 'x-real-ip': '198.51.100.1' }), header).ip
    ).toBe('8.8.8.8')
  })

  it('fails at startup on a value that would fail on every request', () => {
    expect(() => validateTrustProxy({ from: ['not-an-ip'] })).toThrow(
      /trustProxy.from/
    )
    expect(() => validateTrustProxy({ hops: 0, from: 'loopback' })).toThrow(
      /hops/
    )
    expect(() => validateTrustProxy({} as any)).toThrow(/needs `from`/)
    expect(() => new App({ env: 'test', trustProxy: { from: 'x' } })).toThrow(
      /trustProxy.from/
    )
  })
})
