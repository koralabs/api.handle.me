-- Offline candidate: binds a caller-supplied typed DUMP inventory, including absent targets.
-- It does not establish authentic/complete input or authorize publication; no live replay calls it.
-- KEYS: ticket, scanner lease, loader owner, registry, used prefixes, staged keys.
-- ARGV: ticket id, scanner owner, loader owner, expected generation-present,
--       expected generation, count, then type (hash/set/zset/none), DUMP bytes per key.
local ticket,lease,owner,registry,reservations=KEYS[1],KEYS[2],KEYS[3],KEYS[4],KEYS[5]
local id,scanner,loader=ARGV[1],ARGV[2],ARGV[3]
local tag=ticket and string.match(ticket,'^(%{api:[a-z0-9_-]+%}):snapshot_loader:publication_pending$')
if not tag or lease~=tag..':scanner:lease' or owner~=tag..':snapshot_loader:owner' or
  reservations~=tag..':snapshot_loader:used_prefixes' or not id or id=='' or
  not scanner or scanner=='' or not loader or not string.match(loader,'^[a-z0-9-]+$') then return -1 end
local prefix='stage:'..tag..':'..loader
if registry~=prefix..':__registry' then return -1 end
if redis.call('GET',lease)~=scanner or redis.call('GET',owner)~=loader or
  redis.call('PTTL',lease)<=0 or redis.call('PTTL',owner)<=0 then return 0 end
local state=redis.call('HGET',ticket,'state')
if redis.call('PTTL',ticket)~=-1 or redis.call('HGET',ticket,'id')~=id or
  redis.call('HGET',ticket,'scanner')~=scanner or redis.call('HGET',ticket,'loader')~=loader or
  (state~='prepared' and state~='inventory-sealed') or redis.call('HGET',ticket,'stagePrefix')~=prefix or
  redis.call('HGET',ticket,'generationPresent')~=ARGV[4] or redis.call('HGET',ticket,'generation')~=ARGV[5] then return -2 end
if redis.call('PTTL',registry)~=-1 or redis.call('SISMEMBER',registry,registry)~=1 or
  redis.call('PTTL',reservations)~=-1 or redis.call('SISMEMBER',reservations,prefix)~=1 then return -3 end
local n=tonumber(ARGV[6])
if not n or n%1~=0 or n<0 or n>256 or #KEYS~=5+n or #ARGV~=6+2*n then return -1 end
if redis.call('SCARD',registry)~=n+1 then return -4 end
local inventory,previous={},''
for i=1,n do
  local key,kind,dump=KEYS[5+i],ARGV[5+2*i],ARGV[6+2*i]
  if not key or key<=previous or string.sub(key,1,#prefix+1)~=prefix..':' or key==registry or
    (kind~='hash' and kind~='set' and kind~='zset' and kind~='none') or not dump then return -4 end
  if redis.call('SISMEMBER',registry,key)~=1 then return -4 end
  local ttl=redis.call('PTTL',key)
  local actual=redis.call('TYPE',key)
  if type(actual)=='table' then actual=actual.ok end
  if actual~=kind then return -4 end
  if kind=='none' then
    if ttl~=-2 or dump~='' then return -4 end
  elseif ttl~=-1 or redis.call('DUMP',key)~=dump then return -4 end
  inventory[i]=#key..':'..key..':'..kind..':'..#dump..':'..dump
  previous=key
end
local bytes=table.concat(inventory,'|')
if state=='inventory-sealed' then
  if redis.call('HGET',ticket,'inventory')~=bytes then return -4 end
  return 2 -- exact retained ticket and still-matching private keys, not publication evidence
end
-- One ticket update closes the cooperative candidate writer barrier.
redis.call('HSET',ticket,'inventory',bytes,'state','inventory-sealed')
return 1
