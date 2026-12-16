-- Offline prototype only: the live snapshot worker does not call this script.
-- KEYS: ticket, scanner lease, loader owner, private staged hash, private key registry,
--       durable used-prefix set.
-- ARGV: ticket id, scanner owner, loader owner, hash field, value.
-- This covers a single HSET, not the other commands used for snapshot replay.
local id, scanner, loader, field, value = ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5]
local tag = KEYS[1] and string.match(KEYS[1], '^(%{api:[a-z0-9_-]+%}):snapshot_loader:publication_pending$')
if not tag or KEYS[2] ~= tag .. ':scanner:lease' or KEYS[3] ~= tag .. ':snapshot_loader:owner' then return -1 end
if not id or id == '' or not scanner or scanner == '' or not loader or loader == '' or
   not field or field == '' or value == nil then return -1 end
if redis.call('GET', KEYS[2]) ~= scanner or redis.call('GET', KEYS[3]) ~= loader or
   redis.call('PTTL', KEYS[2]) <= 0 or redis.call('PTTL', KEYS[3]) <= 0 then return 0 end
if redis.call('HGET', KEYS[1], 'id') ~= id or redis.call('HGET', KEYS[1], 'scanner') ~= scanner or
   redis.call('HGET', KEYS[1], 'loader') ~= loader or redis.call('HGET', KEYS[1], 'state') ~= 'prepared' then return -2 end
local prefix = redis.call('HGET', KEYS[1], 'stagePrefix')
if not prefix or prefix ~= 'stage:' .. tag .. ':' .. loader or KEYS[5] ~= prefix .. ':__registry' or
   not KEYS[4] or string.sub(KEYS[4], 1, #prefix + 1) ~= prefix .. ':' or
   #KEYS[4] <= #prefix + 1 or KEYS[4] == KEYS[5] then return -3 end
if redis.call('SISMEMBER', KEYS[5], KEYS[5]) ~= 1 then return -4 end
if KEYS[6] ~= tag .. ':snapshot_loader:used_prefixes' or redis.call('PTTL', KEYS[6]) ~= -1 or
   redis.call('SISMEMBER', KEYS[6], prefix) ~= 1 then return -5 end
-- Register first: if the following HSET fails, cleanup still sees this key.
redis.call('SADD', KEYS[5], KEYS[4])
redis.call('HSET', KEYS[4], field, value)
return 1
