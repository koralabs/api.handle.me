-- Offline experiment only. All writers, readers and cleanup must cooperate;
-- the live scanner does not use this protocol. A persistent sentinel registry
-- and nonreused pin IDs are external prerequisites. Pins do not expire here:
-- leaked or uncertain pins deliberately block collection until reconciled.
-- KEYS: active pointer, immutable image, that image's pin registry, pin key,
--       expected current image (for collection), publication ticket.
-- ARGV: action, opaque pin owner token.
local pointer, image, registry, pin = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local action, token = ARGV[1], ARGV[2]
local tag = pointer and string.match(pointer, '^(%{api:[a-z0-9_-]+%}):scanner:active_image$')
if not tag or not image or string.sub(image,1,#tag+7) ~= tag..':image:' or
   not string.match(string.sub(image,#tag+8),'^[a-z0-9-]+$') or registry ~= image..':pins' or
   not pin or string.sub(pin,1,#image+5) ~= image..':pin:' or
   not string.match(string.sub(pin,#image+6),'^[a-z0-9-]+$') then return -1 end
if not token or token == '' then return -1 end
local current = redis.call('GET', pointer)
if not current or redis.call('PTTL',pointer) ~= -1 or redis.call('PTTL',registry) ~= -1 or
   redis.call('SISMEMBER',registry,registry) ~= 1 then return -2 end
if action == 'pin' then
  if current ~= image then return 0 end
  if redis.call('PTTL',image) ~= -1 or redis.call('PTTL',pin) ~= -2 or redis.call('SISMEMBER',registry,pin) ~= 0 then return -2 end
  -- Register first; an error before SET leaves an orphan that blocks collection.
  redis.call('SADD',registry,pin)
  if redis.call('SET',pin,token,'NX') ~= 'OK' then return -2 end
  return 1
end
if action == 'read' then
  if redis.call('PTTL',pin) ~= -1 or redis.call('GET',pin) ~= token or
     redis.call('SISMEMBER',registry,pin) ~= 1 or redis.call('PTTL',image) ~= -1 then return -2 end
  local value=redis.call('GET',image)
  if not value or value=='' then return -2 end
  return value
end
if action == 'release' then
  if redis.call('PTTL',pin) ~= -1 or redis.call('GET',pin) ~= token or redis.call('SISMEMBER',registry,pin) ~= 1 then return -2 end
  -- DEL before SREM: an interrupted release leaves an orphan registry member.
  redis.call('DEL',pin)
  redis.call('SREM',registry,pin)
  return 1
end
if action == 'collect' then
  if KEYS[6]~=tag..':scanner:image_publication' or redis.call('EXISTS',KEYS[6])~=0 then return -2 end
  if current==image or current~=KEYS[5] or string.sub(current,1,#tag+7)~=tag..':image:' or
     not string.match(string.sub(current,#tag+8),'^[a-z0-9-]+$') or
     redis.call('PTTL',KEYS[5]) ~= -1 or redis.call('PTTL',image) ~= -1 or redis.call('SCARD',registry) ~= 1 then return -2 end
  local currentValue=redis.call('GET',KEYS[5])
  if not currentValue or currentValue=='' then return -2 end
  -- The retained sentinel is evidence, not a reusable identifier reservation.
  redis.call('DEL',image)
  return 1
end
return -1
