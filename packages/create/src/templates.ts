export function packageJsonTemplate(
  name: string,
  useEslint: boolean,
  useTypeScript: boolean
): string {
  const scripts: Record<string, string> = {
    dev: 'exisjs dev',
    build: 'exisjs build',
    // Needs no command link, which `npm prune` removes with the CLI
    start: 'node .exis/server/main.js',
    test: 'exisjs test',
  }

  if (useEslint) {
    scripts.lint = 'eslint .'
    scripts['lint:fix'] = 'eslint . --fix'
  }

  const pkg: {
    name: string
    version: string
    private: boolean
    scripts: Record<string, string>
    dependencies: Record<string, string>
    type?: string
    engines: Record<string, string>
    devDependencies?: Record<string, string>
  } = {
    name,
    version: '0.1.0',
    private: true,
    type: 'module',
    engines: {
      node: '>=24.0.0',
    },

    scripts,
    dependencies: {
      exisjs: '^0.11.1',
    },
  }

  // The exisjs command (dev, build, test) is a development tool
  if (useTypeScript) {
    pkg.devDependencies = {
      '@exisjs/cli': '^0.11.1',
      '@types/node': '^24.19.2',
      prettier: '^3.9.10',
      typescript: '^5.9.3',
    }
  } else {
    pkg.devDependencies = {
      '@exisjs/cli': '^0.11.1',
      prettier: '^3.9.10',
    }
  }

  if (useEslint) {
    pkg.devDependencies = {
      ...(pkg.devDependencies || {}),
      eslint: '^10.13.0',
      '@eslint/js': '^10.0.1',
      'eslint-config-prettier': '^10.1.8',
    }
    if (useTypeScript) {
      pkg.devDependencies['typescript-eslint'] = '^8.72.1'
    }
  }

  return JSON.stringify(pkg, null, 2)
}

export function tsconfigTemplate(alias = '@/*'): string {
  return JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        lib: ['esnext'],
        allowJs: true,
        skipLibCheck: true,
        strict: true,
        esModuleInterop: true,
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
        module: 'esnext',
        moduleResolution: 'bundler',
        resolveJsonModule: true,
        isolatedModules: true,
        noEmit: true,
        paths: {
          [alias]: ['./src/*'],
        },
        types: ['node'],
      },
      include: [
        'src/**/*.ts',
        'tests/**/*.ts',
        '*.config.ts',
        '*.config.js',
        '*.ts',
      ],
      exclude: ['node_modules', '.exis', 'dist', 'build'],
    },
    null,
    2
  )
}

export function exisConfigTemplate(useTypeScript: boolean): string {
  if (useTypeScript) {
    return `import type { ExisConfig } from 'exisjs/config'

const config: ExisConfig = {
  port: Number(process.env.PORT) || 4000,
  host: '0.0.0.0',

  // Browsers only accept credentialed requests from explicit origins, so list
  // them in CORS_ORIGIN (comma-separated). Without it, any origin may call
  // the API, but without cookies.
  cors: process.env.CORS_ORIGIN
    ? { origin: process.env.CORS_ORIGIN.split(','), credentials: true }
    : false,

  logger: {
    level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
    pretty: process.env.NODE_ENV !== 'production',
  },

  helmet: { enabled: true },
  asyncContext: true,
  compression: true,

  // Deny by default: a route needs a signed-in req.user unless it is marked
  // public, so a forgotten check closes a route instead of opening it
  authorization: { defaultPolicy: 'authenticated' },

  // /_health (liveness, for Docker) and /_ready (readiness, for load balancers)
  healthcheck: { enabled: true },

  // Swagger UI at /docs, development only: published API docs help attackers
  docs: { enabled: process.env.NODE_ENV !== 'production' },

  test: {
    include: ['tests/**/*.test.ts'],
  },
}

export default config
`
  }

  return `/** @type {import('exisjs/config').ExisConfig} */
const config = {
  port: Number(process.env.PORT) || 4000,
  host: '0.0.0.0',

  // Browsers only accept credentialed requests from explicit origins, so list
  // them in CORS_ORIGIN (comma-separated). Without it, any origin may call
  // the API, but without cookies.
  cors: process.env.CORS_ORIGIN
    ? { origin: process.env.CORS_ORIGIN.split(','), credentials: true }
    : false,

  logger: {
    level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
    pretty: process.env.NODE_ENV !== 'production',
  },

  helmet: { enabled: true },
  asyncContext: true,
  compression: true,

  // Deny by default: a route needs a signed-in req.user unless it is marked
  // public, so a forgotten check closes a route instead of opening it
  authorization: { defaultPolicy: 'authenticated' },

  // /_health (liveness, for Docker) and /_ready (readiness, for load balancers)
  healthcheck: { enabled: true },

  // Swagger UI at /docs, development only: published API docs help attackers
  docs: { enabled: process.env.NODE_ENV !== 'production' },

  test: {
    include: ['tests/**/*.test.js'],
  },
}

export default config
`
}

export function envTsTemplate(useTypeScript: boolean): string {
  if (useTypeScript) {
    return `import { tex } from 'exisjs/validator'

export const env = tex.env({
  PORT: tex.number({ default: 4000 }),
  NODE_ENV: tex.enum(['development', 'production', 'test'] as const, {
    default: 'development',
  }),
  CORS_ORIGIN: tex.string({ optional: true }),
}).parse(process.env)
`
  } else {
    return `import { tex } from 'exisjs/validator'

export const env = tex.env({
  PORT: tex.number({ default: 4000 }),
  NODE_ENV: tex.enum(['development', 'production', 'test'], {
    default: 'development',
  }),
  CORS_ORIGIN: tex.string({ optional: true }),
}).parse(process.env)
`
  }
}

export function serverTemplate(
  paradigm: string,
  useTypeScript: boolean
): string {
  if (paradigm === 'oop') {
    const importType = useTypeScript
      ? `\nimport type { App } from 'exisjs'`
      : ''
    const paramType = useTypeScript ? ': App' : ''

    return `import { Server } from 'exisjs/decorators'${importType}

@Server()
export default class RootServer {
  async onStart(_app${paramType}) {
    // Runs once before the server accepts requests: register providers,
    // warm caches, start background workers.
    // Databases: call registerDatabase() (see src/database/db) and ExisJS
    // connects them right after this and disconnects them on shutdown.
  }

  async onReady(_app${paramType}) {
    // Runs on every instance after the databases connect, before the port
    // opens: per-instance work that needs a connected database, such as
    // warming a cache. Indexes and seed data do not belong here: put them in
    // src/database/sync.ts and seed.ts (run by exisjs db sync / db seed).
  }

  async onListen(_app${paramType}) {
    // Runs after the port is bound and the banner is printed: start jobs
    // and log here, after the banner.
  }

  async onClose(_app${paramType}) {
    // Runs during graceful shutdown: release what ExisJS does not manage
    // (queues, browser sessions, workers). Registered databases are
    // disconnected automatically; do not disconnect them here.
  }
}
`
  }

  return `import { exis } from 'exisjs'

export default exis({
  async onStart(_app) {
    // Runs once before the server accepts requests: register providers,
    // warm caches, start background workers.
    // Databases: call registerDatabase() (see src/database/db) and ExisJS
    // connects them right after this and disconnects them on shutdown.
  },

  async onReady(_app) {
    // Runs on every instance after the databases connect, before the port
    // opens: per-instance work that needs a connected database, such as
    // warming a cache. Indexes and seed data do not belong here: put them in
    // src/database/sync.ts and seed.ts (run by exisjs db sync / db seed).
  },

  async onListen(_app) {
    // Runs after the port is bound and the banner is printed: start jobs
    // and log here, after the banner.
  },

  async onClose(_app) {
    // Runs during graceful shutdown: release what ExisJS does not manage
    // (queues, browser sessions, workers). Registered databases are
    // disconnected automatically; do not disconnect them here.
  }
})
`
}

export function healthRouteTemplate(paradigm: string): string {
  if (paradigm === 'oop') {
    return `import { Controller, Get, Public } from 'exisjs/decorators'

@Controller()
export default class HealthController {
  @Get('/')
  @Public()
  check() {
    return { 
      status: 'ok',
      timestamp: new Date().toISOString()
    }
  }
}
`
  }

  return `import { controller, route } from 'exisjs/router'

export default controller({
  check: route.get('/', {
    public: true,
    handle() {
      return { 
        status: 'ok',
        timestamp: new Date().toISOString()
      }
    }
  })
})
`
}

export function rootRouteTemplate(paradigm: string): string {
  if (paradigm === 'oop') {
    return `import { Controller, Get, Public } from 'exisjs/decorators'

@Controller()
export default class RootController {
  @Get('/')
  @Public()
  welcome() {
    return { message: 'Welcome to Exis JS!' }
  }
}
`
  }

  return `import { controller, route } from 'exisjs/router'

export default controller({
  welcome: route.get('/', {
    public: true,
    handle() {
      return { message: 'Welcome to Exis JS!' }
    }
  })
})
`
}

export function envTemplate(): string {
  return `PORT=4000
NODE_ENV=development
# Comma-separated browser origins allowed to send cookies/credentials.
# Leave unset to allow any origin without credentials.
# CORS_ORIGIN=http://localhost:5173
`
}

export function gitignoreTemplate(): string {
  return `# See https://help.github.com/articles/ignoring-files/ for more about ignoring files.

# Exis JS Cache & Artifacts
.exis/
dist/
build/

# Dependencies
node_modules/
.pnp
.pnp.*
.yarn/*
!.yarn/patches
!.yarn/plugins
!.yarn/releases
!.yarn/versions

# Environment Variables & Secrets
.env
.env.*
!.env.example

# Testing & Coverage
coverage/
.nyc_output/

# OS Artifacts
.DS_Store
Thumbs.db
*.pem

# Debug Logs
npm-debug.log*
yarn-debug.log*
yarn-error.log*
pnpm-debug.log*
.pnpm-debug.log*

# TypeScript
*.tsbuildinfo
`
}

export function readmeTemplate(name: string): string {
  return `# ${name}

This is an [Exis JS](https://github.com/v25group/exisjs) project bootstrapped with \`create-exis\`.

## Getting Started

First, run the development server:

\`\`\`bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
\`\`\`

Open [http://localhost:4000](http://localhost:4000) with your API client or browser to see the result.

You can start editing the API by modifying \`src/http/health/route.ts\`. The server auto-updates as you edit the file.

This project uses built-in file-system routing to automatically map your \`src/http/\` structure to HTTP endpoints.

## Learn More

To learn more about Exis JS, take a look at the following resources:

- [Exis JS Documentation](https://github.com/v25group/exisjs/tree/main/docs) - learn about Exis JS features and API.
- [File-System Routing Guide](https://github.com/v25group/exisjs/blob/main/docs/02-routing.md) - learn how to structure your API.

You can check out [the Exis JS GitHub repository](https://github.com/v25group/exisjs) - your feedback and contributions are welcome!

## Deploy

The easiest way to deploy your Exis JS app is on any Node.js compatible hosting platform (Vercel, Render, Railway, DigitalOcean).
`
}

export function eslintTemplate(useTypeScript: boolean): string {
  if (useTypeScript) {
    return `import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import eslintConfigPrettier from 'eslint-config-prettier';

export default tseslint.config(
  {
    ignores: ['.exis/**', 'exis.d.ts', 'node_modules/**', 'coverage/**'],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      // A leading underscore marks a parameter that is intentionally unused
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  eslintConfigPrettier,
);
`
  }
  return `import eslint from '@eslint/js';
import eslintConfigPrettier from 'eslint-config-prettier';

export default [
  {
    ignores: ['.exis/**', 'exis.d.ts', 'node_modules/**', 'coverage/**'],
  },
  eslint.configs.recommended,
  {
    languageOptions: {
      globals: { process: 'readonly', console: 'readonly', Buffer: 'readonly' },
    },
    rules: {
      // A leading underscore marks a parameter that is intentionally unused
      'no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  eslintConfigPrettier,
];
`
}

export function agentsTemplate(): string {
  return `<!-- BEGIN:exisjs-agent-rules -->

# This is ExisJS

This repository uses **ExisJS**, an efficient, lightweight TypeScript backend framework. 

ExisJS has highly specific architectural conventions, built-in subsystems, and routing paradigms that differ significantly from Express, NestJS, or traditional Node.js setups. 

Before writing any code or suggesting third-party libraries for Database, ORM, or Authentication:
1. Read the relevant official documentation located locally at \`node_modules/exisjs/dist/docs/\` (guides in \`content/\`, API reference in \`reference/\`).
2. Familiarize yourself with the two supported routing paradigms: **Functional** (\`exisjs/router\`) and **Class-Based OOP** (\`exisjs/decorators\`). Always respect the paradigm currently established in the file.
3. Databases: ExisJS has no ORM. Use the project's ORM or driver (Drizzle, Prisma, Mongoose...) and register the connection with \`registerDatabase()\` so ExisJS connects it at startup, reports it on \`/_ready\` and disconnects it on shutdown. Start order: \`onStart\`, then databases connect, then \`onReady\`, then the port opens. Indexes and seed data go in \`src/database/sync.ts\` and \`src/database/seed.ts\` (default-exported async functions that receive a \`DatabaseTaskContext\` from \`exisjs/database\`), run by \`exisjs db sync\` and \`exisjs db seed\` in the release phase, never at startup. \`onReady\` is only for per-instance work that needs a connected database (cache warm-up); never put it in \`onStart\`.
4. Boundaries: every exported \`(req, res, next)\` function in a \`boundary.ts\` runs for every route in that folder and its sub-folders. Never export a middleware from a boundary just to import it into one route file; put it in its own file. The server refuses to start when a route lists a middleware its boundary exports.
5. Authentication: ExisJS does not issue or verify tokens. Verify them in a boundary or guard (for example with \`jose\`), put the user on \`req.user\`, and declare access with \`@Roles\` / \`@Permissions\` / \`@Public\` (or \`roles\` / \`permissions\` / \`public\` on functional routes).
6. Several instances: rate limits, idempotency keys, cron locks and \`@Cacheable\` results live in one process by default. With more than one instance, use the stores of \`@exisjs/redis\` or \`@exisjs/mongo\` (see \`node_modules/exisjs/dist/docs/content/scaling.mdx\`).

This block is generated by \`create-exis\`. Leaving it in your workspace ensures AI coding assistants maintain context and write idiomatic, efficient ExisJS code.

<!-- END:exisjs-agent-rules -->
`
}

export function prettierrcTemplate(): string {
  return `{
  "semi": false,
  "singleQuote": true,
  "trailingComma": "es5",
  "printWidth": 80,
  "tabWidth": 2
}
`
}

export function prettierignoreTemplate(): string {
  return `.exis
node_modules
dist
coverage
`
}

export function commonAuthGuardTemplate(
  paradigm: string,
  useTypeScript: boolean
): string {
  const ctxParam = useTypeScript ? 'context: ExecutionContext' : 'context'
  const typeImport = useTypeScript
    ? `import type { ExecutionContext } from 'exisjs/decorators'\n`
    : ''
  if (paradigm === 'oop') {
    const imports = useTypeScript
      ? `import { Injectable, type ExecutionContext } from 'exisjs/decorators'`
      : `import { Injectable } from 'exisjs/decorators'`
    return `${imports}

@Injectable()
export class AuthGuard {
  async canActivate(${ctxParam}) {
    // Replace with a real check (verify the token's signature and expiry).
    // Until then it refuses, so it can't reach production allowing everyone
    const token = context.switchToHttp().getRequest().headers.authorization
    if (!token) return false
    throw new Error('AuthGuard is not implemented: verify the token first')
  }
}
`
  }
  return `${typeImport}// Functional Guard Example
// Replace with a real check (verify the token's signature and expiry).
// Until then it refuses, so it can't reach production allowing everyone
export const authGuard = async (${ctxParam}) => {
  const token = context.switchToHttp().getRequest().headers.authorization
  if (!token) return false
  throw new Error('authGuard is not implemented: verify the token first')
}
`
}

export function dbConnectionTemplate(_useTypeScript: boolean): string {
  return `// Database lifecycle
//
// Register your client once and ExisJS connects it at startup (a failed
// connection stops the boot), reports it in health checks, and disconnects it
// once on shutdown, after in-flight requests have finished.
//
// import { registerDatabase } from 'exisjs/database'
// import { pool } from './pool' // pg, Prisma, Drizzle, Mongoose...
//
// registerDatabase({
//   name: 'main',
//   connect: () => pool.connect(),
//   disconnect: () => pool.end(),
//   isHealthy: async () => (await pool.query('select 1')).rowCount === 1,
// })
//
// Then import this file from src/http/server so it runs at startup.

export {}
`
}

export function dbTaskTemplate(
  task: 'sync' | 'seed',
  useTypeScript: boolean
): string {
  const header =
    task === 'sync'
      ? `// Run by \`exisjs db sync\` in the release phase, once per deploy, not on
// every instance: create or update indexes here.
`
      : `// Run by \`exisjs db seed\` in the release phase: insert starter data here.
// Make it safe to run twice (upsert, or check first).
`
  const example =
    task === 'sync'
      ? `  // await users.createIndex({ email: 1 }, { unique: true })`
      : `  // await users.updateOne({ email: 'admin@example.com' }, { $setOnInsert: { role: 'admin' } }, { upsert: true })`
  const importLine = useTypeScript
    ? `import type { DatabaseTaskContext } from 'exisjs/database'

`
    : ''
  const param = useTypeScript ? '{ log }: DatabaseTaskContext' : '{ log }'
  return `${header}${importLine}export default async function ${task}(${param})${useTypeScript ? ': Promise<void>' : ''} {
${example}
  log.info('${task === 'sync' ? 'indexes in sync' : 'seed data in place'}')
}
`
}

export function exampleCronTemplate(
  paradigm: string,
  _useTypeScript: boolean
): string {
  if (paradigm === 'oop') {
    return `import { Injectable, Cron, CronExpression } from 'exisjs/decorators'

@Injectable()
export default class CleanupService {
  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT, {
    name: 'daily-cleanup',
    timezone: 'UTC',
    preventOverlap: true,
  })
  async handle() {
    console.log('[Cron] Running daily cleanup task...')
  }
}
`
  }

  return `import { cron, CronExpression } from 'exisjs/cron'

export default cron({
  name: 'daily-cleanup',
  schedule: CronExpression.EVERY_DAY_AT_MIDNIGHT,
  timezone: 'UTC',
  preventOverlap: true,
  async run({ log }) {
    log.info('Running daily cleanup task...')
  },
})
`
}

export function userSchemaTemplate(useTypeScript: boolean): string {
  const importSchema = useTypeScript
    ? "import type { ResolveSchema } from 'exisjs/validator'\n"
    : ''
  return `${importSchema}import { tex } from 'exisjs/validator'

export const createUserSchema = tex.object({
  name: tex.string({ min: 1 }),
  email: tex.email(),
  password: tex.string({ min: 8 }),
})

export const userParamsSchema = tex.object({
  id: tex.string(),
})

${useTypeScript ? 'export type CreateUserDto = ResolveSchema<typeof createUserSchema>' : ''}
`
}

export function userServiceTemplate(
  paradigm: string,
  useTypeScript: boolean
): string {
  const isOop = paradigm === 'oop'
  const tsType = useTypeScript ? ': CreateUserDto' : ''
  const returnType = useTypeScript ? ': Promise<User>' : ''
  const arrayReturnType = useTypeScript ? ': Promise<User[]>' : ''
  const foundReturnType = useTypeScript ? ': Promise<User>' : ''

  if (isOop) {
    return `import { Injectable } from 'exisjs/decorators'
import { HttpError } from 'exisjs/error'
${useTypeScript ? "import type { CreateUserDto } from './schema'\n\nexport interface User {\n  id: number\n  name: string\n  email: string\n  createdAt: Date\n}\n" : ''}
@Injectable({ scope: 'singleton' })
export class UserService {
  private users${useTypeScript ? ': User[]' : ''} = []

  async create(userDto${tsType})${returnType} {
    // Keep the password out of what is stored and returned; a real app
    // hashes it (argon2, bcrypt) and stores only the hash
    const newUser = {
      id: Date.now(),
      name: userDto.name,
      email: userDto.email,
      createdAt: new Date(),
    }
    this.users.push(newUser)
    return newUser
  }

  async findAll()${arrayReturnType} {
    return this.users
  }

  async findById(id: string)${foundReturnType} {
    const user = this.users.find((u) => String(u.id) === id)
    if (!user) throw HttpError.notFound('User')
    return user
  }
}
`
  }

  return `import { HttpError } from 'exisjs/error'
${useTypeScript ? "import type { CreateUserDto } from './schema'\n\nexport interface User {\n  id: number\n  name: string\n  email: string\n  createdAt: Date\n}\n" : ''}// In-memory user store
const users${useTypeScript ? ': User[]' : ''} = []

export async function createUser(userDto${tsType})${returnType} {
  // Keep the password out of what is stored and returned; a real app
  // hashes it (argon2, bcrypt) and stores only the hash
  const newUser = {
    id: Date.now(),
    name: userDto.name,
    email: userDto.email,
    createdAt: new Date(),
  }
  users.push(newUser)
  return newUser
}

export async function getUsers()${arrayReturnType} {
  return users
}

export async function getUserById(id: string)${foundReturnType} {
  const user = users.find((u) => String(u.id) === id)
  if (!user) throw HttpError.notFound('User')
  return user
}
`
}

export function rootBoundaryTemplate(paradigm: string): string {
  if (paradigm === 'oop') {
    return `import { Boundary } from 'exisjs/decorators'
import type { Request, Response, Next, BoundaryContext } from 'exisjs/router'

@Boundary({
  // Response headers for every route below this folder
  headers: {},
})
export default class RootBoundary {
  // Named middleware running in declaration order before child routes
  logRequest(req: Request, res: Response, next: Next) {
    next()
  }

  // Wrapper around all requests in this boundary
  async handle(ctx: BoundaryContext, next: Next) {
    return next()
  }
}
`
  }

  return `import { defineBoundary } from 'exisjs/router'
import type { Request, Response, Next, BoundaryContext } from 'exisjs/router'

export const config = defineBoundary({
  // Response headers for every route below this folder
  headers: {},
})

// Named middleware running in declaration order before child routes
export function logRequest(req: Request, res: Response, next: Next) {
  next()
}

// Wrapper around all requests in this boundary
export default async function (ctx: BoundaryContext, next: Next) {
  return next()
}
`
}

export function userRouteTemplate(
  paradigm: string,
  useTypeScript: boolean
): string {
  const tsType = useTypeScript ? ': CreateUserDto' : ''

  if (paradigm === 'oop') {
    return `import { Controller, Get, Post, Body, Param, Public } from 'exisjs/decorators'
import { Inject } from 'exisjs/di'
import { UserService } from './service'
import { createUserSchema, userParamsSchema } from './schema'
${useTypeScript ? "import type { CreateUserDto } from './schema'\n" : ''}
// Example only: public so it works before sign-in exists. Remove @Public()
// once req.user is set, and every route here requires a signed-in user
@Controller()
@Public()
export default class UsersController {
  // Dependencies are injected by token: @Inject(Class) on the parameter
  constructor(
    @Inject(UserService) private readonly userService: UserService
  ) {}

  @Get('/')
  async getUsers() {
    return this.userService.findAll()
  }

  @Get('/:id', { params: userParamsSchema })
  async getUserById(@Param('id') id: string) {
    return this.userService.findById(id)
  }

  @Post('/', { body: createUserSchema })
  async createUser(@Body() body${tsType}) {
    return this.userService.create(body)
  }
}
`
  }

  return `import { controller, route } from 'exisjs/router'
import * as userService from './service'
import { createUserSchema, userParamsSchema } from './schema'

// Example only: public so it works before sign-in exists. Remove the
// \`public: true\` lines once req.user is set
export default controller({
  getUsers: route.get('/', {
    public: true,
    async handle() {
      return userService.getUsers()
    }
  }),

  getUserById: route.get('/:id', {
    public: true,
    params: userParamsSchema,
    async handle({ params }) {
      return userService.getUserById(params.id)
    }
  }),

  createUser: route.post('/', {
    public: true,
    body: createUserSchema,
    async handle({ body }) {
      return userService.createUser(body)
    }
  })
})
`
}

export function userTestTemplate(
  paradigm: string,
  _useTypeScript: boolean
): string {
  if (paradigm === 'oop') {
    return `import { describe, it, expect, createTestContext } from 'exisjs/testing'
import RootServer from '../src/http/server'

describe('Users API', () => {
  const api = createTestContext(RootServer)

  it('should return 200 at /users', async () => {
    const res = await api.get('/users')

    expect(res.status).toBe(200)
    expect(Array.isArray(res.body)).toBe(true)
  })
})
`
  }

  return `import { describe, it, expect, createTestContext } from 'exisjs/testing'
import server from '../src/http/server'

describe('Users API', () => {
  const api = createTestContext(server)

  it('should return 200 at /users', async () => {
    const res = await api.get('/users')

    expect(res.status).toBe(200)
    expect(Array.isArray(res.body)).toBe(true)
  })
})
`
}
