import fs from 'node:fs'
import path from 'node:path'

const c = {
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
  white: '\x1b[37m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  reset: '\x1b[0m',
  magenta: '\x1b[35m',
  purple: '\x1b[38;2;160;70;255m',
}

export interface ParsedError {
  message: string
  title: string
  file?: string
  line?: number
  column?: number
  hint?: string | null
  cleanStack?: string[]
  codeFrame?: string
}

/**
 * Frames that are never the developer's own code: Node.js itself, every
 * package under node_modules (ExisJS and its source maps included), and the
 * framework's own folders when it runs from this repository.
 */
const INTERNAL_STACK_PATTERNS = [
  /\(?node:/i,
  // [\\/]: Windows stack paths use backslashes
  /node_modules[\\/]/i,
  /packages[\\/](?:exisjs|cli)[\\/](?:dist|src|bin)[\\/]/i,
  /at async (?:Promise\.all|Promise\.allSettled|runHandlers|startServer)/i,
  /\(<anonymous>\)$/,
]

function isInternalFrame(line: string): boolean {
  return INTERNAL_STACK_PATTERNS.some((pattern) => pattern.test(line))
}

/** "mongodb", "@scope/pkg", "node" or "exisjs": who a library frame belongs to. */
function frameOwner(line: string): string {
  const pkg = /node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/i.exec(line)
  if (pkg) return pkg[1].replace(/\\/g, '/')
  if (/node:/i.test(line)) return 'node'
  if (/packages[\\/](exisjs|cli)[\\/]/i.test(line)) return 'exisjs'
  return 'library code'
}

/**
 * Strips internal framework and runtime frames from a stack trace,
 * leaving only user application code frames.
 */
export function stripInternalStackFrames(stack?: string): string[] {
  if (!stack) return []
  const lines = stack.split('\n').map((l) => l.trim())
  const userFrames: string[] = []

  for (const line of lines) {
    if (!line.startsWith('at ')) continue
    if (!isInternalFrame(line)) userFrames.push(line)
  }

  return userFrames
}

/**
 * The stack with library frames folded ("… 6 frames in mongodb"), for an
 * error whose own code isn't the app's: shows the path that led there
 * without pretending a dependency's line is where the mistake is.
 */
export function foldStack(stack?: string, max = 8): string[] {
  if (!stack) return []
  const out: string[] = []
  let run: { owner: string; count: number } | null = null
  const flush = () => {
    if (run) {
      out.push(
        `… ${run.count} frame${run.count === 1 ? '' : 's'} in ${run.owner}`
      )
    }
    run = null
  }
  for (const raw of stack.split('\n')) {
    const line = raw.trim()
    if (!line.startsWith('at ')) continue
    if (isInternalFrame(line)) {
      const owner = frameOwner(line)
      if (run && run.owner === owner) run.count++
      else {
        flush()
        run = { owner, count: 1 }
      }
    } else {
      flush()
      out.push(line)
    }
  }
  flush()
  return out.slice(0, max)
}

/** The error, then each `cause` under it (at most `max` deep, no loops). */
function causeChain(err: unknown, max = 5): Error[] {
  const chain: Error[] = []
  let current: unknown = err
  while (current instanceof Error && chain.length < max) {
    if (chain.includes(current)) break
    chain.push(current)
    current = (current as { cause?: unknown }).cause
  }
  return chain
}

/**
 * Hides the password in connection strings (`mongodb://user:secret@host`),
 * which drivers sometimes repeat in their messages.
 */
export function redactCredentials(text: string): string {
  return text.replace(
    /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^@\s/]+)@/gi,
    '$1$2:****@'
  )
}

const DATABASE_ERROR_NAMES =
  /^Mongo\w*Error$|^MongooseServerSelectionError$|^SequelizeConnection\w*Error$|^PrismaClientInitializationError$/

function isDatabaseConnectError(chain: Error[]): boolean {
  return chain.some(
    (e) =>
      (e as { failures?: unknown }).failures !== undefined ||
      /failed to connect database/i.test(e.message || '') ||
      (DATABASE_ERROR_NAMES.test(e.name || '') &&
        /topology|server selection|connect|connection string|scheme|ECONNREFUSED|ENOTFOUND/i.test(
          e.message || ''
        ))
  )
}

/**
 * Intelligently classifies errors into human-readable, domain-specific titles.
 */
export function categorizeError(err: Error): string {
  const msg = (err.message || '').toLowerCase()
  const name = err.name || ''

  if (isDatabaseConnectError(causeChain(err))) {
    return 'Database connection failed'
  }

  if (
    msg.includes('environment variable') ||
    msg.includes('missing_env_var') ||
    msg.includes('tex.env') ||
    msg.includes('.env')
  ) {
    return 'Environment Configuration Error'
  }

  if (
    msg.includes('tex.') ||
    msg.includes('validation') ||
    msg.includes('expects tex.') ||
    msg.includes('zod') ||
    name === 'ValidatorError' ||
    name === 'ValidationError'
  ) {
    return 'Validation Schema Error'
  }

  if (
    msg.includes('route') ||
    msg.includes('radixtree') ||
    msg.includes('duplicate route') ||
    msg.includes('controller') ||
    msg.includes('@get') ||
    msg.includes('@post') ||
    msg.includes('@put') ||
    msg.includes('@delete')
  ) {
    return 'Route Configuration Error'
  }

  if (
    msg.includes('cannot resolve token') ||
    msg.includes('circular dependency') ||
    msg.includes('provider') ||
    msg.includes('dependency injection') ||
    msg.includes('ioc')
  ) {
    return 'Dependency Injection Error'
  }

  if (
    msg.includes('boundary') ||
    msg.includes('beforehandle') ||
    msg.includes('afterhandle') ||
    msg.includes('middleware')
  ) {
    return 'Boundary & Middleware Error'
  }

  if (
    name === 'SyntaxError' ||
    msg.includes('unexpected token') ||
    msg.includes('syntaxerror')
  ) {
    return 'Syntax Error'
  }

  if (
    msg.includes('cannot find module') ||
    msg.includes('module_not_found') ||
    msg.includes('err_module_not_found')
  ) {
    return 'Module Import Error'
  }

  if (msg.includes('eaddrinuse') || msg.includes('address already in use')) {
    return 'Port Conflict Error'
  }

  return 'Runtime Exception'
}

/**
 * Generates an actionable, developer-friendly hint based on common coding mistakes.
 */
export function generateErrorHint(err: Error): string | null {
  const chain = causeChain(err)
  const all = chain.map((e) => e.message || '').join('\n')

  // A connection string that isn't one (blank, quoted, a placeholder)
  if (
    /invalid scheme|connection string|invalid url|ERR_INVALID_URL/i.test(all) &&
    isDatabaseConnectError(chain)
  ) {
    return (
      'The database address your app passes to the driver is not a valid connection string ' +
      '(for MongoDB it must start with mongodb:// or mongodb+srv://). Check the variable that holds it, ' +
      "usually MONGODB_URI or DATABASE_URL, in .env or the host's settings: it may be blank, quoted, or still a placeholder."
    )
  }

  // The database isn't running or can't be reached
  const unreachable =
    /(?:ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH)\s+([^\s,)]+)/i.exec(
      all
    ) ?? /connect to ([^\s,)]+)/i.exec(all)
  if (unreachable && isDatabaseConnectError(chain)) {
    return `The database at ${redactCredentials(unreachable[1])} can't be reached. Check that it is running and that the address in .env is right.`
  }
  if (
    /topology is closed|server selection timed out|client must be connected/i.test(
      all
    )
  ) {
    return (
      'The database client gave up or was closed before this ran, usually because it could not connect: the connect error is the real cause. ' +
      'Work that needs the database (indexes, cache warm-up) belongs in onReady(app), which runs after the databases connect.'
    )
  }

  const msg = err.message || ''

  // Missing required environment variable
  if (
    msg.toLowerCase().includes('missing') &&
    msg.toLowerCase().includes('environment variable')
  ) {
    const varMatch =
      msg.match(/["']([A-Z0-9_]+)["']/i) || msg.match(/\b([A-Z0-9_]{3,})\b/)
    const varName = varMatch ? varMatch[1] : 'the variable'
    return `Add ${varName} to your .env file or declare a default value using tex.string({ default: '...' }) in src/config/env.ts.`
  }

  // Schema expects enum / object but received undefined
  if (
    msg.includes('expects tex.enum') ||
    (msg.includes('expects') && msg.includes('received undefined'))
  ) {
    return 'Did you forget to provide a default value, or mark the field optional via .optional()?'
  }

  // Cannot find module
  if (
    msg.includes('Cannot find module') ||
    msg.includes('ERR_MODULE_NOT_FOUND')
  ) {
    return 'Check for typos in the import path or ensure the dependency is installed in package.json.'
  }

  // Missing decorator / return
  if (msg.toLowerCase().includes('route handler must be a function')) {
    return 'Verify that your controller method is decorated with @Get(), @Post(), etc., and has a valid handler function.'
  }

  // DI Resolution failure
  if (
    msg.toLowerCase().includes('cannot resolve token') ||
    msg.toLowerCase().includes('no provider found')
  ) {
    return 'Ensure the service is decorated with @Injectable() or registered in providers array in your boundary/server.'
  }

  // Port conflict
  if (msg.includes('EADDRINUSE') || msg.includes('address already in use')) {
    return "Another process is already using this port. Stop the other process or start on another port with 'exisjs dev --port <port>'."
  }

  // Generic hint if none matched
  return null
}

export function parseErrorLocation(
  err: Error,
  fallbackFile?: string
): ParsedError {
  const title = categorizeError(err)
  const hint = generateErrorHint(err)
  const cleanStack = stripInternalStackFrames(err.stack)
  const result: ParsedError = {
    message: err.message || 'An unexpected error occurred.',
    title,
    hint,
    cleanStack,
    file: fallbackFile,
  }

  // An error about the app's layout names the app file or folder itself;
  // the stack only shows where the framework noticed it
  for (const e of causeChain(err)) {
    const appFile = (e as { appFile?: unknown }).appFile
    if (typeof appFile === 'string') {
      result.file = appFile
      return result
    }
  }

  // The first frame in the app's own files, from the error or, when it was
  // thrown entirely inside a library, from the error that caused it
  for (const e of causeChain(err)) {
    const found = firstAppLocation(e.stack)
    if (found) {
      Object.assign(result, found)
      return result
    }
  }

  // Otherwise no location: a dependency's line is never shown as the mistake
  return result
}

/** file, line and column of the first stack frame in the app's own code. */
function firstAppLocation(
  stack?: string
): { file: string; line: number; column: number } | null {
  if (!stack) return null
  for (const raw of stack.split('\n')) {
    const line = raw.trim()
    if (isInternalFrame(line)) continue

    const match =
      // at fn (file:line:col)
      line.match(/\((.+):(\d+):(\d+)\)$/) ??
      // at file:line:col
      line.match(/^at\s+(.+):(\d+):(\d+)$/) ??
      // bare file:line:col (TypeScript / esbuild compile errors)
      line.match(/^(.+\.[cm]?[jt]sx?):(\d+):(\d+)/)
    if (match) {
      const file = match[1].startsWith('file://')
        ? decodeURIComponent(
            match[1].replace(
              /^file:\/\/\/?/,
              process.platform === 'win32' ? '' : '/'
            )
          )
        : match[1]
      return {
        file,
        line: parseInt(match[2], 10),
        column: parseInt(match[3], 10),
      }
    }
  }
  return null
}

export function buildCodeFrame(
  filePath: string,
  errorLine: number,
  errorCol?: number,
  contextLines = 2
): string {
  try {
    if (!fs.existsSync(filePath)) return ''
    const source = fs.readFileSync(filePath, 'utf-8')
    const lines = source.split('\n')
    const start = Math.max(0, errorLine - contextLines - 1)
    const end = Math.min(lines.length, errorLine + contextLines)

    const gutterWidth = String(end).length
    const output: string[] = []

    for (let i = start; i < end; i++) {
      const lineNum = String(i + 1).padStart(gutterWidth, ' ')
      const isErrorLine = i + 1 === errorLine

      if (isErrorLine) {
        output.push(`  ${c.red}${c.bold}> ${lineNum} | ${lines[i]}${c.reset}`)
        if (errorCol && errorCol > 0) {
          const pointerPadding = ' '.repeat(gutterWidth + errorCol + 2)
          output.push(`  ${c.red}${c.bold}  | ${pointerPadding}^${c.reset}`)
        }
      } else {
        output.push(`  ${c.gray}  ${lineNum} | ${lines[i]}${c.reset}`)
      }
    }

    return output.join('\n')
  } catch {
    return ''
  }
}

/**
 * Formats a clean, human-readable terminal error envelope for developers.
 */
export function renderDevErrorToString(
  err: Error,
  optionsOrFile?: string | { routeFile?: string; title?: string }
): string {
  const fallbackFile =
    typeof optionsOrFile === 'string' ? optionsOrFile : optionsOrFile?.routeFile
  const customTitle =
    typeof optionsOrFile === 'object' ? optionsOrFile.title : undefined

  const parsed = parseErrorLocation(err, fallbackFile)
  const title = customTitle || parsed.title

  // Format relative file path for clean reading
  let displayFile = parsed.file || fallbackFile || 'unknown'
  try {
    if (displayFile && path.isAbsolute(displayFile)) {
      displayFile = path
        .relative(process.cwd(), displayFile)
        .replace(/\\/g, '/')
    }
  } catch {
    /* keep as is */
  }

  const lineInfo = parsed.line
    ? `:${parsed.line}${parsed.column ? ':' + parsed.column : ''}`
    : ''

  const output: string[] = []
  output.push('')
  output.push(
    `  ${c.red}${c.bold}✗ [exis] ${title}${c.reset}${displayFile !== 'unknown' ? ` in ${c.cyan}${displayFile}${lineInfo}${c.reset}` : ''}`
  )
  output.push(
    `    ${redactCredentials(err.message || 'An error occurred during execution.')}`
  )

  // What led to it: each cause whose message the line above doesn't already say
  let said = err.message || ''
  for (const cause of causeChain(err).slice(1)) {
    const text = cause.message || cause.name
    if (!text || said.includes(text)) continue
    output.push(`    ${c.gray}Caused by:${c.reset} ${redactCredentials(text)}`)
    said += '\n' + text
  }

  // Render code frame if file and line are known
  let framed = false
  if (parsed.file && parsed.line) {
    const frame = buildCodeFrame(parsed.file, parsed.line, parsed.column)
    if (frame) {
      output.push('')
      output.push(frame)
      framed = true
    }
  }

  // No line of the app's own to show: the path that led here, with library
  // frames folded. DEBUG=exis shows every frame.
  if (!framed) {
    const verbose = /\bexis\b/.test(process.env.DEBUG ?? '')
    const chain = causeChain(err)
    const deepest = chain[chain.length - 1] ?? err
    const lines = verbose
      ? (deepest.stack ?? '')
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.startsWith('at '))
      : foldStack(deepest.stack, 6)
    if (lines.length > 0) {
      output.push('')
      for (const l of lines) output.push(`    ${c.gray}${l}${c.reset}`)
    }
  }

  // Render actionable hint if available
  const hint = parsed.hint
  if (hint) {
    output.push('')
    output.push(
      `    ${c.yellow}${c.bold}Hint:${c.reset} ${c.yellow}${hint}${c.reset}`
    )
  }

  output.push('')
  return output.join('\n')
}

/**
 * Prints a clean error envelope directly to terminal.
 */
export function formatDevError(
  err: Error,
  optionsOrFile?: string | { routeFile?: string; title?: string }
): void {
  const formatted = renderDevErrorToString(err, optionsOrFile)
  console.error(formatted)
}

export function formatCliError(err: Error, file?: string): void {
  formatDevError(err, file)
}

/**
 * The same facts as the dev view, as one structured log record (pino's
 * fatal level and field names): title, message, causes, hint, and the app's
 * file when known. No code frame or colours, and passwords are hidden.
 */
export function errorLogRecord(err: Error): Record<string, unknown> {
  const parsed = parseErrorLocation(err)
  const causes = causeChain(err)
    .slice(1)
    .map((e) => redactCredentials(e.message || e.name))
  let location: string | undefined
  if (parsed.file) {
    location = path.isAbsolute(parsed.file)
      ? path.relative(process.cwd(), parsed.file).split(path.sep).join('/')
      : parsed.file
    if (parsed.line) location += `:${parsed.line}`
  }
  return {
    level: 60,
    time: Date.now(),
    msg: `Server failed to start: ${parsed.title}`,
    err: {
      type: err.name,
      message: redactCredentials(err.message || ''),
      ...(causes.length > 0 && { causes }),
      ...(location && { location }),
      ...(parsed.hint && { hint: parsed.hint }),
      ...((err as { code?: unknown }).code !== undefined && {
        code: (err as { code?: unknown }).code,
      }),
    },
  }
}

export function devErrorResponse(err: Error, routeFile?: string): object {
  const parsed = parseErrorLocation(err, routeFile)

  return {
    success: false,
    error: {
      code: 'DEV_ERROR',
      title: parsed.title,
      message: err.message,
      file: routeFile || parsed.file,
      line: parsed.line,
      column: parsed.column,
      hint: parsed.hint,
    },
  }
}
