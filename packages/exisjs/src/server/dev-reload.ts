/**
 * True while the app runs again after an `exisjs dev` reload; false on the
 * first start of a dev session, under `exisjs start` and in production.
 *
 * Every reload starts a new process, so module state can't tell a reload
 * from a first start. Use it to log or schedule something once per dev
 * session:
 *
 *     if (!isDevReload()) console.log('[Cron] daily reminder scheduled')
 */
export function isDevReload(): boolean {
  return Boolean(process.env.__EXIS_DEV_SERVER && process.env.__EXIS_IS_RESTART)
}
