#!/usr/bin/env node

import { Command } from 'commander'
import { banner, c } from './utils'
import { devCommand } from './commands/dev'
import { buildCommand } from './commands/build'
import { startCommand } from './commands/start'
import { canonicalizeCwd } from 'exisjs/internal'

// dev, start, run and db import app files by path: one spelling of the
// working directory (`z:pp` vs `Z:pp`) keeps them one module instance
canonicalizeCwd()

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pkg = require('../package.json')

const program = new Command()

program
  .name('exisjs')
  .alias('exis')
  .description('The ExisJS Framework CLI')
  .version(pkg.version, '-v, --version', 'Output the current version')

// ─── dev ─────────────────────────────────────────────────────────────────────

program
  .command('dev')
  .description('Start the development server with hot reload')
  .option('-p, --port <port>', 'Port to listen on')
  .option('-H, --host <host>', 'Host to bind to')
  .option('-e, --entry <file>', 'Custom entry file path')
  .option('--force', 'Start even if a dev server for this port is running')
  .option(
    '--strict-port',
    'Stop if the port is taken, instead of using the next free one'
  )
  .action(async (options) => {
    await devCommand(options)
  })

// ─── build ────────────────────────────────────────────────────────────────────

program
  .command('build')
  .description('Compile TypeScript to production JavaScript')
  .option('-o, --out-dir <dir>', 'Output directory (default: dist)')
  .option('--no-clean', 'Skip cleaning the output directory')
  .option(
    '--skip-env-check',
    'Skip build-time route and environment validation'
  )
  .option(
    '--dry-run',
    'Compile and bundle without failing on missing environment variables'
  )
  .option(
    '-m, --mode <mode>',
    'Environment mode to load (e.g. production, staging, development)'
  )
  .action(async (options) => {
    await buildCommand(options)
  })

// ─── clean ────────────────────────────────────────────────────────────────────

program
  .command('migrate')
  .description('Update this project to the @exisjs/cli layout (0.10)')
  .option('--dry-run', 'Show the changes without writing them')
  .action(async (options) => {
    const { migrateCommand } = await import('./commands/migrate')
    await migrateCommand(options)
  })

program
  .command('clean')
  .alias('cl')
  .description('Clean .exis build artifacts and cached types')
  .option('-a, --all', 'Also remove dist/ directory if present')
  .action(async (options) => {
    const { cleanCommand } = await import('./commands/clean')
    await cleanCommand(options)
  })

// ─── start ────────────────────────────────────────────────────────────────────

program
  .command('start')
  .description('Start the production server')
  .option('-p, --port <port>', 'Port to listen on')
  .option('-H, --host <host>', 'Host to bind to')
  .option('-e, --entry <file>', 'Custom entry file path')
  .option('--no-env-file', 'Read no .env file (EXIS_NO_ENV_FILE=1)')
  .action(async (options) => {
    await startCommand(options)
  })

// ─── routes ───────────────────────────────────────────────────────────────────

program
  .command('routes')
  .description('Print the application routing table')
  .option('-e, --entry <file>', 'Custom entry file path')
  .option(
    '-m, --method <method>',
    'Filter endpoints by HTTP method (e.g. GET, POST)'
  )
  .option(
    '-f, --filter <keyword>',
    'Filter endpoints by path, method, or source'
  )
  .option('--json', 'Output routes as JSON')
  .option(
    '--audit',
    'Fail on open routes not reviewed in routes-audit.json (exit code 1)'
  )
  .action(async (options) => {
    const { routesCommand } = await import('./routes')
    await routesCommand(process.cwd(), options)
  })

// ─── init ─────────────────────────────────────────────────────────────────────

program
  .command('init')
  .description('Initialize a new Exis JS project in the current directory')
  .action(async () => {
    const { initCommand } = await import('./commands/init')
    await initCommand()
  })

// ─── exports ──────────────────────────────────────────────────────────────────

program
  .command('exports')
  .description('List all available framework exports')
  .action(async () => {
    const { exportsCommand } = await import('./commands/exports')
    await exportsCommand()
  })

// ─── console ──────────────────────────────────────────────────────────────────

program
  .command('console')
  .alias('repl')
  .description('Start the interactive REPL console')
  .option('-e, --entry <file>', 'Custom entry file path')
  .action(async (options) => {
    const { replCommand } = await import('./commands/repl')
    await replCommand(options)
  })

// ─── test ─────────────────────────────────────────────────────────────────────

program
  .command('test [files...]')
  .description('Run the native test suite (node:test)')
  .option('--watch', 'Watch for file changes and re-run tests')
  .option('-u, --update', 'Update test snapshots')
  .option('-e, --entry <file>', 'Custom entry file path')
  .option(
    '--force-exit',
    'End each test file once its tests finish, even if handles are still open'
  )
  .action(async (files, options) => {
    const { testCommand } = await import('./commands/test')
    await testCommand({ ...options, files })
  })

// ─── run / exec ───────────────────────────────────────────────────────────────

program
  .command('run <scriptOrCmd> [args...]')
  .alias('exec')
  .description(
    'Execute a TypeScript/JavaScript script or CLI tool with ExisJS .env loaded'
  )
  .allowUnknownOption()
  .option('-e, --env <file>', 'Custom env file to load')
  .option(
    '-m, --mode <mode>',
    'Environment mode to load (e.g. production, development, staging)'
  )
  .action(async (scriptOrCmd, args, options) => {
    const { runCommand } = await import('./commands/run')
    await runCommand(scriptOrCmd, args, options)
  })

// ─── db ───────────────────────────────────────────────────────────────────────

program
  .command('db')
  .description(
    'Deploy steps: sync indexes (src/database/sync.ts) or seed data (src/database/seed.ts)'
  )
  .argument('<step>', 'sync | seed')
  .option(
    '--built',
    'Run the `exisjs build` output (.exis/server) instead of the source'
  )
  .option('-m, --mode <mode>', 'Environment mode to load (e.g. production)')
  .addHelpText(
    'after',
    `
Each step is a file with a default-exported async function:
  src/database/sync.ts   exisjs db sync   create or update indexes
  src/database/seed.ts   exisjs db seed   insert default data (idempotent)

The app boots without listening: .env and exis.config load, onStart runs and
the databases registered with registerDatabase() connect. onReady does not
run. The exit code is 1 if the step or a database connection fails.

Run both once per release, before the new version starts:
  exisjs db sync && exisjs db seed`
  )
  .action(async (step, options) => {
    const { dbCommand } = await import('./commands/db')
    await dbCommand(step, options)
  })

// ─── info ─────────────────────────────────────────────────────────────────────

program
  .command('info')
  .description('Show environment and version information')
  .action(() => {
    banner()
    console.log(
      `${c.gray}  Version:  ${c.reset}${c.cyan}${pkg.version}${c.reset}`
    )
    console.log(
      `${c.gray}  Node.js:  ${c.reset}${c.cyan}${process.version}${c.reset}`
    )
    console.log(
      `${c.gray}  Platform: ${c.reset}${c.cyan}${process.platform}${c.reset}`
    )
    console.log(
      `${c.gray}  Arch:     ${c.reset}${c.cyan}${process.arch}${c.reset}`
    )
    console.log()
  })

// ─── doctor ───────────────────────────────────────────────────────────────────

program
  .command('doctor')
  .description(
    'Diagnose project health, native Rust acceleration, routes, and config'
  )
  .action(async () => {
    const { doctorCommand } = await import('./commands/doctor')
    await doctorCommand()
  })

// ─── Default: show banner on bare `exisjs` / `exis` ─────────────────────────

if (process.argv.length === 2) {
  banner()
  console.log(`${c.gray}  Usage:${c.reset}`)
  console.log(`    ${c.cyan}exisjs dev${c.reset}              Start dev server`)
  console.log(
    `    ${c.cyan}exisjs build${c.reset}            Build for production`
  )
  console.log(
    `    ${c.cyan}exisjs start${c.reset}            Start production server`
  )
  console.log(
    `    ${c.cyan}exisjs routes${c.reset}           Inspect application routing table`
  )
  console.log(`    ${c.cyan}exisjs test${c.reset}             Run test suite`)
  console.log(
    `    ${c.cyan}exisjs run <file>${c.reset}       Run script or tool with ExisJS .env loaded`
  )
  console.log(
    `    ${c.cyan}exisjs db sync|seed${c.reset}     Sync indexes or seed data (deploy step)`
  )
  console.log(
    `    ${c.cyan}exisjs doctor${c.reset}           Run project health and environment diagnostics`
  )
  console.log(
    `    ${c.cyan}exisjs info${c.reset}             Show environment info`
  )
  console.log(
    `    ${c.cyan}exisjs init${c.reset}             Initialize a project in current directory`
  )
  console.log(
    `    ${c.cyan}exisjs exports${c.reset}          List all available framework exports`
  )
  console.log(
    `    ${c.cyan}exisjs generate <type>${c.reset}  Scaffold a new feature`
  )
  console.log()
  console.log(
    `${c.dim}  (Short alias '${c.cyan}exis${c.dim}' is also available)${c.reset}`
  )
  console.log()
  process.exit(0)
}

// ─── generate ─────────────────────────────────────────────────────────────────

program
  .command('generate')
  .alias('g')
  .description('Generate new features')
  .argument(
    '<type>',
    'Type to generate (resource|crud|route|controller|service|schema|model|boundary|plugin|middleware|test)'
  )
  .argument('[name]', 'Name of the feature')
  .option(
    '--oop',
    'Generate using Class-Based (OOP) paradigm instead of Functional'
  )
  .option(
    '--plain',
    'Plain file names (route.ts, service.ts, schema.ts) instead of users.route.ts'
  )
  // Named files are the default since 0.11; the flag stays for old scripts
  .option('-n, --named', 'Named files (the default): users.route.ts')
  .action(async (type, name, options) => {
    const {
      generateCrud,
      generateModel,
      generateController,
      generateService,
      generateSchema,
      generateBoundary,
      generateErrorHandler,
      generateCronJob,
      generatePlugin,
      generateMiddleware,
      generateTest,
    } = await import('./commands/generate')

    if (!name && type !== 'error' && type !== 'err')
      return console.error('Name is required')
    const cwd = process.cwd()

    switch (type) {
      case 'cron':
      case 'job':
        await generateCronJob(name, cwd, options)
        break
      case 'error':
      case 'err':
        await generateErrorHandler(cwd, options)
        break
      case 'resource':
      case 'crud':
        await generateCrud(name, cwd, options)
        break
      case 'model':
        await generateModel(name, cwd, options)
        break
      case 'route':
      case 'controller':
      case 'r':
      case 'c':
        await generateController(name, cwd, options)
        break
      case 'service':
      case 's':
        await generateService(name, cwd, options)
        break
      case 'schema':
      case 'sc':
        await generateSchema(name, cwd, options)
        break
      case 'boundary':
      case 'b':
        await generateBoundary(name, cwd, options)
        break
      case 'plugin':
      case 'p':
        await generatePlugin(name)
        break
      case 'middleware':
      case 'm':
        await generateMiddleware(name)
        break
      case 'test':
      case 't':
        await generateTest(name)
        break
      default:
        console.error(
          'Unknown type. Supported: resource, crud, route, controller, service, schema, model, boundary, error, plugin, middleware, test'
        )
    }
  })

program.parseAsync(process.argv).catch(async (err) => {
  try {
    const { formatCliError } = await import('exisjs/internal')
    formatCliError(err instanceof Error ? err : new Error(String(err)))
  } catch {
    console.error(err)
  }
  process.exit(1)
})
