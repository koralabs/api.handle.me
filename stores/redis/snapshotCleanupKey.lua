-- Offline prototype only. The live snapshot worker does not call this script.
-- KEYS: retained ticket, current scanner lease, old attempt's staged metrics hash,
--       old attempt's private key registry, durable used-prefix set.
-- ARGV: ticket id, current scanner lease owner, original loader owner, original stage prefix.
-- The original ticket must remain present and aborted. A current scanner owner may
-- retry this one-key deletion even if it did not own the original attempt.
-- Returns 1 when a registered key is processed, 2 when the unregistered key is
-- already absent, and a negative status when evidence is insufficient.
local id, scanner, loader, prefix = ARGV[1], ARGV[2], ARGV[3], ARGV[4]
local tag = KEYS[1] and string.match(KEYS[1], '^(%{api:[a-z0-9_-]+%}):snapshot_loader:publication_pending$')
if not tag or KEYS[2] ~= tag .. ':scanner:lease' or not id or id == '' or
   not scanner or scanner == '' or not loader or not string.match(loader, '^[a-z0-9-]+$') or
   not prefix or prefix ~= 'stage:' .. tag .. ':' .. loader or KEYS[3] ~= prefix .. ':metrics' or
   KEYS[4] ~= prefix .. ':__registry' or KEYS[5] ~= tag .. ':snapshot_loader:used_prefixes' then return -1 end
if redis.call('GET', KEYS[2]) ~= scanner or redis.call('PTTL', KEYS[2]) <= 0 then return 0 end
if redis.call('HGET', KEYS[1], 'id') ~= id or redis.call('HGET', KEYS[1], 'loader') ~= loader or
   redis.call('HGET', KEYS[1], 'stagePrefix') ~= prefix or redis.call('HGET', KEYS[1], 'state') ~= 'aborted' then return -2 end
if redis.call('SISMEMBER', KEYS[4], KEYS[4]) ~= 1 then return -3 end
if redis.call('PTTL', KEYS[5]) ~= -1 or redis.call('SISMEMBER', KEYS[5], prefix) ~= 1 then return -5 end
if redis.call('SISMEMBER', KEYS[4], KEYS[3]) ~= 1 then
  if redis.call('EXISTS', KEYS[3]) ~= 0 then return -4 end
  return 2
end
-- Delete before unregistering so a partial error retains cleanup evidence.
redis.call('DEL', KEYS[3])
redis.call('SREM', KEYS[4], KEYS[3])
return 1
