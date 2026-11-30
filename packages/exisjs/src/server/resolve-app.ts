import type { App } from './app'

/**
 * Turns the entry module's export into an `App`, the same way for every
 * entry point that boots an app (`exisjs start`, `exisjs db sync`):
 * `export default exis({ ... })`, an `@Server` class, or an `App` instance.
 * Returns `null` when the module exports none of these.
 */
export async function resolveAppFromModule(mod: any): Promise<App | null> {
  let app = mod?.default || mod?.app
  if (
    app &&
    !app._isExisAppDefinition &&
    typeof app.create !== 'function' &&
    app.default
  ) {
    app = app.default
  }
  const { App: AppClass, setActiveAppInstance } = await import('./app.js')

  if (app && app._isExisAppDefinition) {
    // A functional ExisAppDefinition from exis({})
    const instance = new AppClass(app.options)
    if (app.options.onStart) instance.onStartHook = app.options.onStart
    if (app.options.onReady) instance.onReadyHook = app.options.onReady
    if (app.options.onListen) instance.onListenHook = app.options.onListen
    if (app.options.onClose) instance.onCloseHook = app.options.onClose
    setActiveAppInstance(instance)
    return instance
  }

  // A class decorated with @Server
  if (
    app &&
    typeof app === 'function' &&
    app.prototype &&
    app.prototype[Symbol.for('exisjs:server_config')]
  ) {
    const serverConfig = app.prototype[Symbol.for('exisjs:server_config')]
    const instance = new AppClass({ plugins: serverConfig.plugins })

    const serverInstance = new app()
    if (serverConfig.providers) {
      for (const p of serverConfig.providers) {
        if (Array.isArray(p)) {
          instance.provide(p[0], p[1])
        } else {
          instance.provide(p, p)
        }
      }
    }

    instance.onStartHook = async () => {
      if (typeof serverInstance.onStart === 'function') {
        await serverInstance.onStart(instance)
      }
    }
    if (typeof serverInstance.onReady === 'function') {
      instance.onReadyHook = () => serverInstance.onReady(instance)
    }
    if (typeof serverInstance.onListen === 'function') {
      instance.onListenHook = (_app, address) =>
        serverInstance.onListen(instance, address)
    }
    instance.onCloseHook = async () => {
      if (typeof serverInstance.onClose === 'function') {
        await serverInstance.onClose(instance)
      }
    }

    setActiveAppInstance(instance)
    return instance
  }

  if (
    app &&
    typeof app.create === 'function' &&
    typeof app.listen === 'function'
  )
    return app as App
  return null
}
