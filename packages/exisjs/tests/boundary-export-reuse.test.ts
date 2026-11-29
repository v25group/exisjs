import { App } from '../src/server/app'
import path from 'node:path'
import fs from 'node:fs/promises'
import os from 'node:os'
import { createTestApp } from '../src/testing/client'
import { describe, it, expect, beforeEach, afterEach } from '../src/testing'

// B64: v1/platform/boundary.js exports requireAdminKey so companies/ can
// import it. Every exported (req, res, next) function in a boundary runs for
// the whole folder, so it also refused the reports routes.
describe('a boundary export reused as route middleware (B64)', () => {
  let tmp: string
  let http: string
  const routerPath = path
    .join(__dirname, '../src/router/index')
    .split(path.sep)
    .join('/')

  const write = async (rel: string, body: string) => {
    const file = path.join(http, ...rel.split('/'))
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, body)
  }

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'exis-b64-'))
    http = path.join(tmp, 'src', 'http')
    await write(
      'v1/platform/reports/reports.route.js',
      `const { controller, route } = require('${routerPath}')
       exports.default = controller({
         problems: route.get('/problems', { public: true, handle: () => ({ r: 'problems' }) }),
       })`
    )
  })
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true })
  })

  async function mount(env: 'development' | 'production') {
    const app = new App({ env, server: 'node' })
    if (env === 'development') {
      await (app as any).routeScanner.autoMountRoutes(tmp)
      return app
    }
    app.apiDir = http
    for (const { filePath, routePath } of await (
      app as any
    ).routeScanner.scanDirectory(http)) {
      if (filePath.endsWith('.route.js')) {
        await (app as any).routeScanner.mountRouteFile(filePath, routePath)
      }
    }
    return app
  }

  it('stops with the fix when a route lists a function the boundary exports', async () => {
    await write(
      'v1/platform/boundary.js',
      `exports.requireAdminKey = (req, res, next) =>
         req.headers['x-key'] === 'admin' ? next() : res.status(404).json({ e: 'admin' })`
    )
    await write(
      'v1/platform/companies/companies.route.js',
      `const { controller, route } = require('${routerPath}')
       const { requireAdminKey } = require('../boundary.js')
       exports.default = controller({
         list: route.get('/', { public: true, middleware: [requireAdminKey], handle: () => ({ c: 1 }) }),
       })`
    )

    let err: any
    try {
      await mount('production')
    } catch (e) {
      err = e
    }
    expect(err?.code).toBe('BOUNDARY_MIDDLEWARE_REUSED')
    expect(err.message).toMatch(/lists requireAdminKey in its middleware/)
    expect(err.message).toMatch(/every route under .*v1\/platform\//)
    expect(err.appFile).toMatch(/companies\.route\.js$/)

    // In development the first request to that file reports the same error
    const dev = await mount('development')
    const res = await createTestApp(dev).get('/v1/platform/companies')
    expect(res.status).toBe(500)
  })

  it('still runs an exported boundary middleware for the whole folder', async () => {
    await write(
      'v1/platform/boundary.js',
      `exports.stamp = (req, res, next) => { res.setHeader('x-platform', 'yes'); next() }`
    )
    await write(
      'v1/platform/companies/companies.route.js',
      `const { controller, route } = require('${routerPath}')
       const onlyCompanies = (req, res, next) =>
         req.headers['x-key'] === 'admin' ? next() : res.status(404).json({ e: 'admin' })
       exports.default = controller({
         list: route.get('/', { public: true, middleware: [onlyCompanies], handle: () => ({ c: 1 }) }),
       })`
    )
    for (const env of ['production', 'development'] as const) {
      const client = createTestApp(await mount(env))
      const reports = await client.get('/v1/platform/reports/problems')
      expect(reports.status).toBe(200)
      expect(reports.headers['x-platform']).toBe('yes')
      // Route middleware stays with its own routes
      expect((await client.get('/v1/platform/companies')).status).toBe(404)
      expect(
        (await client.get('/v1/platform/companies').set('x-key', 'admin'))
          .status
      ).toBe(200)
    }
  })
})
