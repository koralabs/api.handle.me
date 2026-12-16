-- Offline design experiment only. Nothing in the live scanner uses this script.
-- A complete scanner image is represented as one opaque immutable string.
-- KEYS: scanner lease, active image pointer, candidate (or read) image key,
--       expected old image key (unused for read), candidate pin registry.
-- ARGV: action, scanner owner, exact candidate bytes, exact old bytes.
-- The caller must supply a complete image and ensure no other writer or cleanup
-- can alter/delete an image. This does not solve registry, history, snapshots,
-- image construction, reader migration, prefix reuse after data loss or size.
local action, owner, old, bytes, oldBytes = ARGV[1], ARGV[2], KEYS[4], ARGV[3], ARGV[4]
local tag = KEYS[1] and string.match(KEYS[1], '^(%{api:[a-z0-9_-]+%}):scanner:lease$')
local function validImage(key)
  return type(key) == 'string' and string.sub(key, 1, #tag + 7) == tag .. ':image:' and
    string.match(string.sub(key, #tag + 8), '^[a-z0-9-]+$') ~= nil
end
if not tag or KEYS[2] ~= tag .. ':scanner:active_image' or not validImage(KEYS[3]) then return -1 end
if action == 'read' then
  local active = redis.call('GET', KEYS[2])
  if not active or redis.call('PTTL', KEYS[2]) ~= -1 then return -2 end
  if active ~= KEYS[3] then return 0 end
  if redis.call('PTTL', KEYS[3]) ~= -1 then return -2 end
  local value = redis.call('GET', KEYS[3])
  if not value or value == '' then return -2 end
  return value
end
if action ~= 'prepare' and action ~= 'publish' then return -1 end
if not owner or owner == '' or not validImage(old) or old == KEYS[3] or KEYS[5] ~= KEYS[3] .. ':pins' or
   not bytes or bytes == '' or not oldBytes or oldBytes == '' then return -1 end
if redis.call('GET', KEYS[1]) ~= owner or redis.call('PTTL', KEYS[1]) <= 0 then return -2 end
if redis.call('GET', KEYS[2]) ~= old or redis.call('PTTL', KEYS[2]) ~= -1 or redis.call('PTTL', old) ~= -1 or redis.call('GET', old) ~= oldBytes then return -3 end
if action == 'prepare' then
  -- Reserve the registry before image creation; a partial failure holds reuse.
  if redis.call('PTTL', KEYS[3]) ~= -2 or redis.call('PTTL', KEYS[5]) ~= -2 then return -4 end
  redis.call('SADD', KEYS[5], KEYS[5])
  if redis.call('SET', KEYS[3], bytes, 'NX') ~= 'OK' then return -4 end
  return 1
end
if redis.call('PTTL', KEYS[3]) ~= -1 or redis.call('GET', KEYS[3]) ~= bytes or
   redis.call('PTTL', KEYS[5]) ~= -1 or redis.call('SISMEMBER', KEYS[5], KEYS[5]) ~= 1 then return -5 end
-- This is the only public mutation. There are no Redis commands after it.
redis.call('SET', KEYS[2], KEYS[3])
return 1
