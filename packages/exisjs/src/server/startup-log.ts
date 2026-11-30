// ExisJS's own startup lines (the cron jobs it mounted) print under the
// "ready" banner, not above it: under `exisjs dev` and `exisjs start` they
// are held until the port is bound. A start that fails prints them with the
// error, so nothing is hidden. On a dev reload they aren't printed at all.
import type { App } from './app'

const held: string[] = []
let released = false

function holding(): boolean {
  return (
    !released &&
    Boolean(process.env.__EXIS_DEV_SERVER || process.env.__EXIS_CLI) &&
    !process.env.__EXIS_REPL &&
    !process.env.__EXIS_TEST
  )
}

/** Logs an ExisJS startup line: once per dev session, under the banner */
export function startupInfo(app: App, message: string): void {
  if (process.env.__EXIS_IS_RESTART) return
  if (holding()) held.push(message)
  else app.log.info(message)
}

/** Prints the held lines; called after the banner, or when the start fails */
export function releaseStartupLogs(app: App | undefined): void {
  released = true
  const lines = held.splice(0)
  for (const line of lines) {
    if (app?.log) app.log.info(line)
    else console.log(line)
  }
}
