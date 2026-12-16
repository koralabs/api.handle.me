-- Offline prototype only: no live snapshot operation calls this script.
-- KEYS: ticket hash, scanner lease, loader owner, snapshot generation, live metrics,
--       private key registry for this attempt, durable used-prefix set.
-- ARGV: action, ticket id, scanner owner, loader owner, generation-present (0/1),
--       generation, cursor-present (0/1), cursor hash, cursor slot, private stage prefix.
-- The ticket is deliberately retained in every state, including aborted.
local action, id, scanner, loader = ARGV[1], ARGV[2], ARGV[3], ARGV[4]
local tag = KEYS[1] and string.match(KEYS[1], '^(%{api:[a-z0-9_-]+%}):snapshot_loader:publication_pending$')
if not tag or KEYS[2] ~= tag .. ':scanner:lease' or KEYS[3] ~= tag .. ':snapshot_loader:owner' or
   KEYS[4] ~= tag .. ':snapshot_loader:generation' or KEYS[5] ~= tag .. ':metrics' then return -1 end
if not action or not id or id == '' or not scanner or scanner == '' or not loader or not string.match(loader, '^[a-z0-9-]+$') then return -1 end
if redis.call('GET', KEYS[2]) ~= scanner or redis.call('GET', KEYS[3]) ~= loader or
   redis.call('PTTL', KEYS[2]) <= 0 or redis.call('PTTL', KEYS[3]) <= 0 then return 0 end

local function matchesImage(generationPresent, expectedGeneration, cursorPresent, expectedHash, expectedSlot)
  local generation = redis.call('GET', KEYS[4])
  if (generationPresent ~= '0' and generationPresent ~= '1') or
     (generationPresent == '0' and generation ~= false) or
     (generationPresent == '1' and (not expectedGeneration or expectedGeneration == '' or generation ~= expectedGeneration)) then return false end
  local hash, slot = redis.call('HGET', KEYS[5], 'currentBlockHash'), redis.call('HGET', KEYS[5], 'currentSlot')
  return (cursorPresent == '0' and hash == false and slot == false) or
    (cursorPresent == '1' and expectedHash and expectedHash ~= '' and expectedSlot and expectedSlot ~= '' and hash == expectedHash and slot == expectedSlot)
end

if action == 'prepare' then
  if (ARGV[5] ~= '0' and ARGV[5] ~= '1') or (ARGV[7] ~= '0' and ARGV[7] ~= '1') then return -1 end
  if ARGV[5] == '1' and (not ARGV[6] or ARGV[6] == '') then return -1 end
  if ARGV[7] == '1' and (not ARGV[8] or ARGV[8] == '' or not ARGV[9] or ARGV[9] == '') then return -1 end
  local stageRoot = ARGV[10] and string.match(ARGV[10], '^(stage:%{api:[a-z0-9_-]+%}:)')
  if not stageRoot or stageRoot ~= 'stage:' .. tag .. ':' or ARGV[10] ~= stageRoot .. loader or
     KEYS[6] ~= ARGV[10] .. ':__registry' or KEYS[7] ~= tag .. ':snapshot_loader:used_prefixes' then return -1 end
  if redis.call('EXISTS', KEYS[1]) ~= 0 or redis.call('EXISTS', KEYS[6]) ~= 0 then return -2 end
  if not matchesImage(ARGV[5], ARGV[6], ARGV[7], ARGV[8], ARGV[9]) then return -3 end
  local reservationTtl = redis.call('PTTL', KEYS[7])
  if reservationTtl >= 0 then return -4 end
  if redis.call('SISMEMBER', KEYS[7], ARGV[10]) ~= 0 then return -4 end
  -- Never remove reservations. If a later command fails, the reserved prefix
  -- is abandoned; it cannot be retried as a fresh attempt.
  redis.call('SADD', KEYS[7], ARGV[10])
  -- The registry sentinel makes an empty registry distinct from a missing one.
  redis.call('SADD', KEYS[6], KEYS[6])
  redis.call('HSET', KEYS[1], 'id', id, 'state', 'prepared', 'scanner', scanner, 'loader', loader,
    'generationPresent', ARGV[5], 'generation', ARGV[6] or '', 'cursorPresent', ARGV[7],
    'cursorHash', ARGV[8] or '', 'cursorSlot', ARGV[9] or '', 'stagePrefix', ARGV[10])
  return 1
end

if redis.call('HGET', KEYS[1], 'id') ~= id or redis.call('HGET', KEYS[1], 'scanner') ~= scanner or
   redis.call('HGET', KEYS[1], 'loader') ~= loader or not ARGV[10] or
   redis.call('HGET', KEYS[1], 'stagePrefix') ~= ARGV[10] then return -2 end
if KEYS[7] ~= tag .. ':snapshot_loader:used_prefixes' or redis.call('PTTL', KEYS[7]) ~= -1 or
   redis.call('SISMEMBER', KEYS[7], ARGV[10]) ~= 1 then return -5 end
local state = redis.call('HGET', KEYS[1], 'state')
if action == 'abort' and state == 'aborted' then return 2 end
if state ~= 'prepared' then return -2 end
if action == 'begin' then
  if KEYS[6] ~= ARGV[10] .. ':__registry' or redis.call('SISMEMBER', KEYS[6], KEYS[6]) ~= 1 then return -4 end
  if not matchesImage(redis.call('HGET', KEYS[1], 'generationPresent'), redis.call('HGET', KEYS[1], 'generation'),
    redis.call('HGET', KEYS[1], 'cursorPresent'), redis.call('HGET', KEYS[1], 'cursorHash'), redis.call('HGET', KEYS[1], 'cursorSlot')) then return -3 end
  -- This barrier alone does not authorize any mutation. A future publish script must
  -- combine its own ticket and image checks with its writes in one server transition.
  redis.call('HSET', KEYS[1], 'state', 'applying')
  return 1
elseif action == 'abort' then
  redis.call('HSET', KEYS[1], 'state', 'aborted')
  return 1
end
return -1
