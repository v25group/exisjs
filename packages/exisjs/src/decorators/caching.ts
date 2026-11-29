import {
  defaultCacheStore,
  getCacheStore,
  markCacheableUsed,
} from '../middleware/cache-store'
import { createLogger } from '../utils/logger'

export {
  MemoryCacheStore,
  setCacheStore,
  getCacheStore,
  type CacheStore,
  type MemoryCacheStoreOptions,
} from '../middleware/cache-store'

export interface CacheableOptions {
  /** Time to live in seconds (default: 300 seconds) */
  ttl?: number
  /** Custom key string or key generator function based on method arguments */
  key?: string | ((...args: any[]) => string)
}

export interface CacheEvictOptions {
  /** Key string or key generator function to evict */
  key: string | ((...args: any[]) => string)
}

/**
 * @deprecated Reads and writes only the default in-memory cache, not a store
 * set with `cache: { store }`. Use `getCacheStore()` instead.
 */
export const methodCache = {
  get(key: string): any {
    return defaultCacheStore.peek(key)
  },
  set(key: string, value: any, ttlSeconds = 300): void {
    defaultCacheStore.put(key, value, ttlSeconds * 1000)
  },
  delete(key: string): void {
    void defaultCacheStore.delete(key)
  },
  clear(): void {
    defaultCacheStore.clear()
  },
}

let storeLog: ReturnType<typeof createLogger> | undefined
// A cache outage must not take the method down: it runs uncached instead
function storeFailed(err: unknown, action: string, key: string): void {
  storeLog ??= createLogger({ level: 'warn' })
  storeLog.warn({ err, key }, `[exis] Cache store ${action} failed`)
}

/**
 * Caches the return value of a service method. Uses the in-memory cache
 * unless the app sets `cache: { store }` in exis.config.ts. With a shared
 * store, return JSON-safe data (see `CacheStore`).
 *
 * @example
 * ```ts
 * @Injectable()
 * export class RoleService {
 *   @Cacheable({ ttl: 300, key: (id) => `role:${id}` })
 *   async findById(id: string) {
 *     return this.db.query('SELECT * FROM roles WHERE id = $1', [id])
 *   }
 * }
 * ```
 */
export function Cacheable(options: CacheableOptions = {}): MethodDecorator {
  return function (
    target: any,
    propertyKey: string | symbol,
    descriptor: PropertyDescriptor
  ) {
    const originalMethod = descriptor.value
    const ttl = options.ttl ?? 300
    markCacheableUsed()

    descriptor.value = async function (...args: any[]) {
      let cacheKey: string
      if (typeof options.key === 'function') {
        cacheKey = options.key(...args)
      } else if (typeof options.key === 'string') {
        cacheKey = `${options.key}:${JSON.stringify(args)}`
      } else {
        const className = target?.constructor?.name || 'Class'
        cacheKey = `${className}.${String(propertyKey)}:${JSON.stringify(args)}`
      }

      // Read the store on every call, so one configured after the class
      // was defined still applies
      const store = getCacheStore()
      let cachedValue: unknown
      try {
        cachedValue = await store.get(cacheKey)
      } catch (err) {
        storeFailed(err, 'read', cacheKey)
      }
      if (cachedValue !== undefined) {
        return cachedValue
      }

      const result = await originalMethod.apply(this, args)
      if (result !== undefined) {
        try {
          await store.set(cacheKey, result, ttl * 1000)
        } catch (err) {
          storeFailed(err, 'write', cacheKey)
        }
      }
      return result
    }

    return descriptor
  }
}

/**
 * Automatically evicts cached keys from the cache after method execution.
 *
 * @example
 * ```ts
 * @Injectable()
 * export class RoleService {
 *   @CacheEvict({ key: (id) => `role:${id}` })
 *   async updateRole(id: string, data: any) {
 *     return this.db.update('roles', id, data)
 *   }
 * }
 * ```
 */
export function CacheEvict(options: CacheEvictOptions): MethodDecorator {
  return function (
    _target: any,
    _propertyKey: string | symbol,
    descriptor: PropertyDescriptor
  ) {
    const originalMethod = descriptor.value

    descriptor.value = async function (...args: any[]) {
      const result = await originalMethod.apply(this, args)

      let cacheKey: string
      if (typeof options.key === 'function') {
        cacheKey = options.key(...args)
      } else {
        cacheKey = options.key
      }

      // Not caught: a failed eviction would leave stale data behind, and
      // the caller should know
      await getCacheStore().delete(cacheKey)
      return result
    }

    return descriptor
  }
}
