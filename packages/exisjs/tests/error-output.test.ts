// B59 and W8: errors pointed at a dependency's or ExisJS's own source line
// as if it were the developer's mistake, under the title "Runtime Exception".
import { describe, expect, it } from '../src/testing'
import {
  parseErrorLocation,
  renderDevErrorToString,
  redactCredentials,
  foldStack,
  errorLogRecord,
} from '../src/error/overlay'
import { RouteConflictError } from '../src/router/scanner/route-conflicts'

// eslint-disable-next-line no-control-regex
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '')

function errorWithStack(
  name: string,
  message: string,
  frames: string[]
): Error {
  const err = new Error(message)
  err.name = name
  err.stack =
    `${name}: ${message}\n` + frames.map((f) => `    at ${f}`).join('\n')
  return err
}

const mongoFrames = [
  'drainWaitQueue (Z:\\app\\node_modules\\mongodb\\src\\sdam\\topology.ts:514:36)',
  'Topology.close (Z:\\app\\node_modules\\mongodb\\src\\sdam\\topology.ts:500:5)',
  'MongoClient.close (Z:\\app\\node_modules\\mongodb\\src\\mongo_client.ts:600:10)',
  'process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
]

describe('dev error output (B59, W8)', () => {
  it("never shows a dependency's line as the location", () => {
    const err = errorWithStack(
      'MongoTopologyClosedError',
      'Topology is closed',
      mongoFrames
    )
    const parsed = parseErrorLocation(err)
    expect(parsed.file).toBeUndefined()
    expect(parsed.line).toBeUndefined()
    expect(parsed.title).toBe('Database connection failed')

    const out = plain(renderDevErrorToString(err))
    expect(out).not.toMatch(/node_modules.mongodb.src.sdam.topology\.ts:514/)
    expect(out).not.toMatch(/Runtime Exception/)
    expect(out).toMatch(/… 3 frames in mongodb/)
    expect(out).toMatch(/onReady/) // the hint says where database work belongs
  })

  it("skips ExisJS's own source-mapped frames and finds the app's line", () => {
    const err = errorWithStack('Error', 'boom', [
      'connectAll (Z:\\app\\node_modules\\exisjs\\src\\database\\lifecycle.ts:130:19)',
      'Z:\\repo\\packages\\exisjs\\src\\lib\\start-server.ts:172:7',
      'onStart (Z:\\app\\src\\http\\server.ts:12:9)',
    ])
    const parsed = parseErrorLocation(err, 'src/http/route.ts')
    expect(parsed.file).toBe('Z:\\app\\src\\http\\server.ts')
    expect(parsed.line).toBe(12)
  })

  it("finds the app's line in the cause when the error itself is a library's", () => {
    const cause = errorWithStack('Error', 'bad input', [
      'check (/srv/app/node_modules/zod/lib/index.js:1:1)',
      'createUser (/srv/app/src/http/users/users.service.ts:40:11)',
    ])
    const err = errorWithStack('Error', 'wrapped', [
      'wrap (/srv/app/node_modules/some-lib/index.js:5:5)',
    ])
    ;(err as any).cause = cause
    const parsed = parseErrorLocation(err)
    expect(parsed.file).toBe('/srv/app/src/http/users/users.service.ts')
    expect(parsed.line).toBe(40)
  })

  it('names a database that could not connect, with the cause and where it tried', () => {
    const cause = errorWithStack(
      'MongoServerSelectionError',
      'connect ECONNREFUSED 127.0.0.1:27017',
      mongoFrames
    )
    const err = new Error(
      '[ExisJS Database] Failed to connect database "mongo": connect ECONNREFUSED 127.0.0.1:27017'
    )
    ;(err as any).cause = cause
    ;(err as any).failures = [{ name: 'mongo', error: cause }]
    const out = plain(renderDevErrorToString(err))
    expect(out).toMatch(/✗ \[exis\] Database connection failed/)
    expect(out).toMatch(/127\.0\.0\.1:27017 can't be reached/)
  })

  it('says what to check for a connection string that is not one', () => {
    const cause = errorWithStack(
      'MongoParseError',
      'Invalid scheme, expected connection string to start with "mongodb://" or "mongodb+srv://"',
      [
        'new ConnectionString (/app/node_modules/mongodb-connection-string-url/src/index.ts:133:13)',
      ]
    )
    const err = new Error(
      `[ExisJS Database] Failed to connect database "mongo": ${cause.message}`
    )
    ;(err as any).cause = cause
    const out = plain(renderDevErrorToString(err))
    expect(out).toMatch(/Database connection failed/)
    expect(out).toMatch(/MONGODB_URI/)
    expect(out).not.toMatch(/mongodb-connection-string-url.src.index\.ts:133/)
  })

  it('prints the cause chain once, and hides passwords in addresses', () => {
    const cause = new Error(
      'getaddrinfo ENOTFOUND db.internal for mongodb://admin:s3cret@db.internal/app'
    )
    const err = new Error('Could not start')
    ;(err as any).cause = cause
    const out = plain(renderDevErrorToString(err))
    expect(out).toMatch(/Caused by: getaddrinfo ENOTFOUND/)
    // (the code frame below shows this test's own source, password included)
    const causedBy = out.split('\n').find((l) => l.includes('Caused by'))
    expect(causedBy).toMatch(/admin:\*\*\*\*@db\.internal/)
    expect(redactCredentials('postgres://u:p@h:5432/db')).toBe(
      'postgres://u:****@h:5432/db'
    )
  })

  it("puts the app's folder, not the framework's check, in a layout error's headline", () => {
    const err = new RouteConflictError(
      'A folder can only hold one route file.',
      'src/http/v1/platform/'
    )
    const out = plain(renderDevErrorToString(err))
    expect(out).toMatch(
      /Route Configuration Error in src\/http\/v1\/platform\//
    )
    expect(out).not.toMatch(/route-conflicts\.ts/)
  })

  it('folds runs of library frames', () => {
    expect(
      foldStack(
        [
          'Error: x',
          ...mongoFrames.map((f) => `    at ${f}`),
          '    at main (/app/src/http/server.ts:3:1)',
        ].join('\n')
      )
    ).toEqual([
      '… 3 frames in mongodb',
      '… 1 frame in node',
      'at main (/app/src/http/server.ts:3:1)',
    ])
  })

  it('gives production the same title, cause and hint as one JSON record', () => {
    const cause = errorWithStack(
      'MongoServerSelectionError',
      'connect ECONNREFUSED 10.0.0.5:27017 (mongodb://app:pw@10.0.0.5)',
      mongoFrames
    )
    const err = new Error(
      '[ExisJS Database] Failed to connect database "mongo": connect ECONNREFUSED 10.0.0.5:27017'
    )
    ;(err as any).cause = cause
    const record = errorLogRecord(err) as any
    expect(record.level).toBe(60)
    expect(record.msg).toBe(
      'Server failed to start: Database connection failed'
    )
    expect(record.err.hint).toMatch(/10\.0\.0\.5:27017 can't be reached/)
    const json = JSON.stringify(record)
    expect(json).not.toMatch(/:pw@/)
    expect(json.includes(String.fromCharCode(27))).toBe(false) // no colours
    // Thrown here, so this file is the "app" location, relative, with its line
    expect(record.err.location).toMatch(
      /^(?:packages\/exisjs\/)?tests\/error-output\.test\.ts:\d+$/
    )
  })
})
