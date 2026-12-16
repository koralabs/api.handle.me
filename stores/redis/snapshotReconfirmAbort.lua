-- Offline prototype only: no live snapshot worker calls this script.
-- KEYS: retained ticket, current scanner lease, private registry, used-prefix set.
-- ARGV: ticket id, current scanner owner, original loader owner, stage prefix.
-- This never changes a ticket. It permits a successor to reconfirm only an
-- already-aborted attempt, not to abort a prepared or applying publisher.
local id, scanner, loader, prefix = ARGV[1], ARGV[2], ARGV[3], ARGV[4]
local tag = KEYS[1] and string.match(KEYS[1], '^(%{api:[a-z0-9_-]+%}):snapshot_loader:publication_pending$')
if not tag or KEYS[2] ~= tag .. ':scanner:lease' or not id or id == '' or
   not scanner or scanner == '' or not loader or not string.match(loader, '^[a-z0-9-]+$') or
   not prefix or prefix ~= 'stage:' .. tag .. ':' .. loader or KEYS[3] ~= prefix .. ':__registry' or
   KEYS[4] ~= tag .. ':snapshot_loader:used_prefixes' then return -1 end
if redis.call('GET', KEYS[2]) ~= scanner or redis.call('PTTL', KEYS[2]) <= 0 then return 0 end
if redis.call('HGET', KEYS[1], 'id') ~= id or redis.call('HGET', KEYS[1], 'loader') ~= loader or
   redis.call('HGET', KEYS[1], 'stagePrefix') ~= prefix or redis.call('HGET', KEYS[1], 'state') ~= 'aborted' then return -2 end
if redis.call('SISMEMBER', KEYS[3], KEYS[3]) ~= 1 then return -3 end
if redis.call('PTTL', KEYS[4]) ~= -1 or redis.call('SISMEMBER', KEYS[4], prefix) ~= 1 then return -4 end
return 2
