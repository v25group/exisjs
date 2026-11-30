import { exis, isDevReload } from 'exisjs'
import { metricsPlugin } from '@/plugins/metrics'
import '@/config/env' // validate environment variables before anything else

export default exis({
  plugins: [metricsPlugin],

  async onStart(app) {
    // Connect databases, warm caches and register shared providers here.
    app.provide('APP_NAME', { useValue: '01-my-app' })
  },

  async onListen(app) {
    // Runs after the "ready" banner, so these lines sit under it. Under
    // `exisjs dev` they print once per session, not on every reload.
    if (!isDevReload()) app.log.info('Application started')
  },

  async onClose() {
    // Release anything ExisJS does not manage (queues, browser sessions...).
    // Databases registered with registerDatabase() are closed automatically.
  },
})
