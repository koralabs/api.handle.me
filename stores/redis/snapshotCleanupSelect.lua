-- Offline prototype only. No live snapshot worker calls this script.
-- KEYS: retained ticket, current scanner lease, private registry, used-prefix set.
-- ARGV: ticket id, current scanner owner, original loader owner, stage prefix.
-- On success returns {1, up to 64 registered keys}; an empty selection proves
-- only that this intact registry currently has no non-sentinel members. Errors
-- return a one-element array with a negative status. Re-select after every batch
-- or uncertain result, and independently fence the deletion transition.
local id, scanner, loader, prefix = ARGV[1], ARGV[2], ARGV[3], ARGV[4]
local tag = KEYS[1] and string.match(KEYS[1], '^(%{api:[a-z0-9_-]+%}):snapshot_loader:publication_pending$')
if not tag or KEYS[2] ~= tag .. ':scanner:lease' or not id or id == '' or
   not scanner or scanner == '' or not loader or not string.match(loader, '^[a-z0-9-]+$') or
   not prefix or prefix ~= 'stage:' .. tag .. ':' .. loader or KEYS[3] ~= prefix .. ':__registry' or
   KEYS[4] ~= tag .. ':snapshot_loader:used_prefixes' then return {-1} end
if redis.call('GET', KEYS[2]) ~= scanner or redis.call('PTTL', KEYS[2]) <= 0 then return {-2} end
if redis.call('HGET', KEYS[1], 'id') ~= id or redis.call('HGET', KEYS[1], 'loader') ~= loader or
   redis.call('HGET', KEYS[1], 'stagePrefix') ~= prefix or redis.call('HGET', KEYS[1], 'state') ~= 'aborted' then return {-3} end
if redis.call('SISMEMBER', KEYS[3], KEYS[3]) ~= 1 then return {-4} end
if redis.call('PTTL', KEYS[4]) ~= -1 or redis.call('SISMEMBER', KEYS[4], prefix) ~= 1 then return {-6} end
local candidates = redis.call('SRANDMEMBER', KEYS[3], 65)
local result = {1}
for _, key in ipairs(candidates) do
  if key ~= KEYS[3] and #result <= 64 then
    -- Bad evidence holds; do not return a partial selection for deletion.
    if string.sub(key, 1, #prefix + 1) ~= prefix .. ':' or #key <= #prefix + 1 then return {-5} end
    result[#result + 1] = key
  end
end
return result
