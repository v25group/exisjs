// Compile-time check that an ioredis client fits RedisClientLike. ioredis is
// an optional peer and may not be installed, so this copies the overloads of
// the commands the stores use from ioredis 5 (built/utils/RedisCommander.d.ts).
// Checked by `npm run typecheck`; nothing here runs.
import type { RedisClientLike } from '../src'

type RedisKey = string | Buffer
type RedisValue = string | Buffer | number
type Callback<T> = (err?: Error | null, result?: T) => void
type Result<T> = Promise<T>

declare class IoRedisShape {
  get(key: RedisKey, callback?: Callback<string | null>): Result<string | null>
  set(
    key: RedisKey,
    value: string | Buffer | number,
    callback?: Callback<'OK'>
  ): Result<'OK'>
  set(
    key: RedisKey,
    value: string | Buffer | number,
    nx: 'NX',
    callback?: Callback<'OK' | null>
  ): Result<'OK' | null>
  set(
    key: RedisKey,
    value: string | Buffer | number,
    millisecondsToken: 'PX',
    milliseconds: number | string,
    callback?: Callback<'OK'>
  ): Result<'OK'>
  set(
    key: RedisKey,
    value: string | Buffer | number,
    millisecondsToken: 'PX',
    milliseconds: number | string,
    nx: 'NX',
    callback?: Callback<'OK' | null>
  ): Result<'OK' | null>
  del(
    ...args: [...keys: RedisKey[], callback: Callback<number>]
  ): Result<number>
  del(...args: [keys: RedisKey[], callback: Callback<number>]): Result<number>
  del(...args: [...keys: RedisKey[]]): Result<number>
  del(...args: [keys: RedisKey[]]): Result<number>
  eval(
    script: string | Buffer,
    numkeys: number | string,
    callback?: Callback<unknown>
  ): Result<unknown>
  eval(
    ...args: [
      script: string | Buffer,
      numkeys: number | string,
      ...args: RedisValue[],
      callback: Callback<unknown>,
    ]
  ): Result<unknown>
  eval(
    ...args: [
      script: string | Buffer,
      numkeys: number | string,
      ...args: RedisValue[],
    ]
  ): Result<unknown>
  evalsha(
    sha1: string | Buffer,
    numkeys: number | string,
    callback?: Callback<unknown>
  ): Result<unknown>
  evalsha(
    ...args: [
      sha1: string | Buffer,
      numkeys: number | string,
      ...args: RedisValue[],
    ]
  ): Result<unknown>
}

declare const ioredis: IoRedisShape
export const fitsRedisClientLike: RedisClientLike = ioredis
