-- Offline prototype only. The live snapshot worker does not use this script.
-- KEYS: retained ticket, current scanner lease, private key registry, used-prefix set.
-- ARGV: ticket id, current scanner owner, original loader owner, stage prefix.
-- Nonnegative result: number of registered keys excluding the retained sentinel.
-- Zero is not proof that no unregistered keys exist or that the registry was not
-- deleted and recreated. All writers and registry integrity must be established.
local id, scanner, loader, prefix = ARGV[1], ARGV[2], ARGV[3], ARGV[4]
local tag = KEYS[1] and string.match(KEYS[1], '^(%{api:[a-z0-9_-]+%}):snapshot_loader:publication_pending$')
if not tag or KEYS[2] ~= tag .. ':scanner:lease' or not id or id == '' or
   not scanner or scanner == '' or not loader or not string.match(loader, '^[a-z0-9-]+$') or
   not prefix or prefix ~= 'stage:' .. tag .. ':' .. loader or KEYS[3] ~= prefix .. ':__registry' or
   KEYS[4] ~= tag .. ':snapshot_loader:used_prefixes' then return -1 end
if redis.call('GET', KEYS[2]) ~= scanner or redis.call('PTTL', KEYS[2]) <= 0 then return -2 end
if redis.call('HGET', KEYS[1], 'id') ~= id or redis.call('HGET', KEYS[1], 'loader') ~= loader or
   redis.call('HGET', KEYS[1], 'stagePrefix') ~= prefix or redis.call('HGET', KEYS[1], 'state') ~= 'aborted' then return -3 end
if redis.call('SISMEMBER', KEYS[3], KEYS[3]) ~= 1 then return -4 end
if redis.call('PTTL', KEYS[4]) ~= -1 or redis.call('SISMEMBER', KEYS[4], prefix) ~= 1 then return -5 end
return redis.call('SCARD', KEYS[3]) - 1
