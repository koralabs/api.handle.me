-- Offline experiment only; no live scanner or worker uses this script.
-- KEYS: scanner lease, active pointer, old image, candidate image,
--       candidate pin registry, publication ticket, old pin registry,
--       per-ticket acknowledgement receipt.
-- ARGV: action, current lease owner, ticket id, preparing owner, old bytes, new bytes.
-- A ticket is retained until acknowledged by a current owner after the pointer
-- and exact images match. Reconcile 2 means an exact receipt exists, not that
-- pending-ticket cleanup is complete or the current image remains healthy.
-- All writers, cleanup and readers must cooperate;
-- registry integrity, nonreuse, full-image correctness and durable storage
-- remain external assumptions. No history or snapshot floor is established.
local lease,pointer,old,new,registry,ticket,oldRegistry,receipt=KEYS[1],KEYS[2],KEYS[3],KEYS[4],KEYS[5],KEYS[6],KEYS[7],KEYS[8]
local action,owner,id,preparer,oldBytes,newBytes=ARGV[1],ARGV[2],ARGV[3],ARGV[4],ARGV[5],ARGV[6]
local tag=lease and string.match(lease,'^(%{api:[a-z0-9_-]+%}):scanner:lease$')
local function image(key)
  return type(key)=='string' and string.sub(key,1,#tag+7)==tag..':image:' and
    string.match(string.sub(key,#tag+8),'^[a-z0-9-]+$')~=nil
end
if not tag or pointer~=tag..':scanner:active_image' or not image(old) or not image(new) or old==new or
  registry~=new..':pins' or oldRegistry~=old..':pins' or ticket~=tag..':scanner:image_publication' or
  not owner or owner=='' or not id or not string.match(id,'^[a-z0-9-]+$') or
  receipt~=tag..':scanner:image_ack:'..id or not preparer or preparer=='' or
  not oldBytes or oldBytes=='' or not newBytes or newBytes=='' then return -1 end
if redis.call('GET',lease)~=owner or redis.call('PTTL',lease)<=0 then return -2 end
local function evidence()
  return redis.call('PTTL',old)==-1 and redis.call('GET',old)==oldBytes and
    redis.call('PTTL',new)==-1 and redis.call('GET',new)==newBytes and
    redis.call('PTTL',oldRegistry)==-1 and redis.call('SISMEMBER',oldRegistry,oldRegistry)==1 and
    redis.call('PTTL',registry)==-1 and redis.call('SISMEMBER',registry,registry)==1
end
local function matches(key)
  return redis.call('PTTL',key)==-1 and redis.call('HGET',key,'id')==id and
    redis.call('HGET',key,'preparer')==preparer and redis.call('HGET',key,'old')==old and
    redis.call('HGET',key,'new')==new and redis.call('HGET',key,'oldBytes')==oldBytes and
    redis.call('HGET',key,'newBytes')==newBytes
end
if action=='prepare' then
  if owner~=preparer or redis.call('EXISTS',ticket)~=0 or redis.call('EXISTS',receipt)~=0 then return -3 end
  if redis.call('PTTL',pointer)~=-1 or redis.call('GET',pointer)~=old or not evidence() then return -4 end
  -- A partially written ticket is retained and prevents another prepare.
  redis.call('HSET',ticket,'id',id,'preparer',preparer,'old',old,'new',new,'oldBytes',oldBytes,'newBytes',newBytes)
  return 1
end
if (action=='ack' or action=='reconcile') and redis.call('EXISTS',receipt)~=0 then
  if not matches(receipt) then return -6 end
  if redis.call('EXISTS',ticket)==0 then return action=='ack' and 1 or 2 end
  local pendingId=redis.call('HGET',ticket,'id')
  if redis.call('PTTL',ticket)~=-1 or not pendingId or not string.match(pendingId,'^[a-z0-9-]+$') then return -3 end
  -- A later ticket is independent: never inspect or remove it on this retry.
  if pendingId~=id then return action=='ack' and 1 or 2 end
  if not matches(ticket) then return -3 end
  if redis.call('PTTL',pointer)~=-1 or redis.call('GET',pointer)~=new or not evidence() then return -4 end
  if action=='reconcile' then return 2 end
  redis.call('DEL',ticket)
  return 1
end
if not matches(ticket) then return -3 end
if redis.call('PTTL',pointer)~=-1 or not evidence() then return -4 end
local current=redis.call('GET',pointer)
if action=='publish' then
  if owner~=preparer or current~=old then return -5 end
  -- Only public mutation; no commands follow this SET.
  redis.call('SET',pointer,new)
  return 1
end
if action=='reconcile' then
  if current==new then return 1 end
  return 0 -- Old or unexpected pointer is never proof of non-publication.
end
if action=='ack' then
  if current~=new then return 0 end
  -- Receipt first: if DEL fails, the retained ticket still fences collection.
  redis.call('HSET',receipt,'id',id,'preparer',preparer,'old',old,'new',new,'oldBytes',oldBytes,'newBytes',newBytes)
  redis.call('DEL',ticket)
  return 1
end
return -1
