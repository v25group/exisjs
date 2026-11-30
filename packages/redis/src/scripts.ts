// Lua scripts the stores run. Each runs atomically inside Redis, so no other
// command can slip in between its steps, even from another instance.

/**
 * Counts one hit in a fixed window.
 * KEYS[1] counter, ARGV[1] window in ms. Returns { count, ms left in window }.
 */
export const INCREMENT_SCRIPT = `local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { count, ttl }`

/**
 * Reads a counter without counting.
 * KEYS[1] counter. Returns { count, ms left in window }, or nil when absent.
 */
export const PEEK_SCRIPT = `local count = redis.call('GET', KEYS[1])
if not count then return nil end
return { tonumber(count), redis.call('PTTL', KEYS[1]) }`

/**
 * Deletes a lock only if this owner still holds it.
 * KEYS[1] lock, ARGV[1] owner token. Returns 1 when deleted.
 */
export const RELEASE_SCRIPT = `if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`

/**
 * Shortens a lock this owner holds to ARGV[2] ms instead of deleting it.
 * KEYS[1] lock, ARGV[1] owner token, ARGV[2] ms to keep it. Returns 1 when set.
 */
export const HOLD_SCRIPT = `if redis.call('GET', KEYS[1]) == ARGV[1] then
  local ttl = redis.call('PTTL', KEYS[1])
  if ttl < 0 or ttl > tonumber(ARGV[2]) then
    redis.call('PEXPIRE', KEYS[1], ARGV[2])
  end
  return 1
end
return 0`
