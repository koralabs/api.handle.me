-- Offline prototype only; the live snapshot worker does not use this script.
-- KEYS: ticket, current scanner lease, private key registry, durable used-prefix
-- set, then up to 64 registered keys.
-- ARGV: ticket id, current scanner owner, original loader owner, stage prefix.
-- Returns the number of supplied keys processed. This does not prove that the
-- registry or the staging prefix is empty.
local id, scanner, loader, prefix = ARGV[1], ARGV[2], ARGV[3], ARGV[4]
local tag = KEYS[1] and string.match(KEYS[1], '^(%{api:[a-z0-9_-]+%}):snapshot_loader:publication_pending$')
if not tag or KEYS[2] ~= tag .. ':scanner:lease' or not id or id == '' or
   not scanner or scanner == '' or not loader or not string.match(loader, '^[a-z0-9-]+$') or
   not prefix or prefix ~= 'stage:' .. tag .. ':' .. loader or KEYS[3] ~= prefix .. ':__registry' or
   KEYS[4] ~= tag .. ':snapshot_loader:used_prefixes' or #KEYS < 5 or #KEYS > 68 then return -1 end
if redis.call('GET', KEYS[2]) ~= scanner or redis.call('PTTL', KEYS[2]) <= 0 then return -2 end
if redis.call('HGET', KEYS[1], 'id') ~= id or redis.call('HGET', KEYS[1], 'loader') ~= loader or
   redis.call('HGET', KEYS[1], 'stagePrefix') ~= prefix or redis.call('HGET', KEYS[1], 'state') ~= 'aborted' then return -3 end
if redis.call('SISMEMBER', KEYS[3], KEYS[3]) ~= 1 then return -5 end
if redis.call('PTTL', KEYS[4]) ~= -1 or redis.call('SISMEMBER', KEYS[4], prefix) ~= 1 then return -6 end
local seen = {}
-- Validate the entire selected batch and its registry membership before any deletion.
for i = 5, #KEYS do
  local key = KEYS[i]
  if string.sub(key, 1, #prefix + 1) ~= prefix .. ':' or #key <= #prefix + 1 or key == KEYS[3] or
     seen[key] or redis.call('SISMEMBER', KEYS[3], key) ~= 1 then return -4 end
  seen[key] = true
end
for i = 5, #KEYS do
  -- If SREM fails after DEL, retaining the registry member permits a safe retry.
  redis.call('DEL', KEYS[i])
  redis.call('SREM', KEYS[3], KEYS[i])
end
return #KEYS - 4
