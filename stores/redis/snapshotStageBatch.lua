-- Offline candidate only; active snapshot replay does not call this script.
-- KEYS: pending ticket, scanner lease, loader owner, private registry,
--       used-prefix reservation, followed by private data keys.
-- ARGV: ticket id, scanner owner, loader owner, operation count, then for each
--       operation: Redis command, one-based KEYS index, argument count, arguments.
-- Every operation is prevalidated and every affected key registered before any
-- write. Redis scripts do not roll back writes after a runtime error; on such an
-- error the ticket and all affected key registrations must be retained.
local ticket,lease,owner,registry,reservations=KEYS[1],KEYS[2],KEYS[3],KEYS[4],KEYS[5]
local id,scanner,loader=ARGV[1],ARGV[2],ARGV[3]
local tag=ticket and string.match(ticket,'^(%{api:[a-z0-9_-]+%}):snapshot_loader:publication_pending$')
if not tag or lease~=tag..':scanner:lease' or owner~=tag..':snapshot_loader:owner' or
  reservations~=tag..':snapshot_loader:used_prefixes' or not id or id=='' or
  not scanner or scanner=='' or not loader or not string.match(loader,'^[a-z0-9-]+$') then return -1 end
if redis.call('GET',lease)~=scanner or redis.call('GET',owner)~=loader or
  redis.call('PTTL',lease)<=0 or redis.call('PTTL',owner)<=0 then return 0 end
local prefix='stage:'..tag..':'..loader
if registry~=prefix..':__registry' or redis.call('PTTL',ticket)~=-1 or redis.call('HGET',ticket,'id')~=id or
  redis.call('HGET',ticket,'scanner')~=scanner or redis.call('HGET',ticket,'loader')~=loader or
  redis.call('HGET',ticket,'state')~='prepared' or redis.call('HGET',ticket,'stagePrefix')~=prefix then return -2 end
if redis.call('PTTL',registry)~=-1 or redis.call('SISMEMBER',registry,registry)~=1 or
  redis.call('PTTL',reservations)~=-1 or redis.call('SISMEMBER',reservations,prefix)~=1 then return -3 end
local count=tonumber(ARGV[4])
if not count or count%1~=0 or count<1 or count>256 then return -1 end
local commands,affected,offset={}, {},5
local limits={HSET='pairs',SADD='many',SREM='many',ZADD='pairs',ZREM='many',ZREMRANGEBYSCORE='range',ZREMRANGEBYRANK='range'}
for i=1,count do
  local cmd,index,n=ARGV[offset],tonumber(ARGV[offset+1]),tonumber(ARGV[offset+2]); offset=offset+3
  local kind=limits[cmd]
  if not kind or not index or index%1~=0 or index<6 or index>#KEYS or not n or n%1~=0 or n<1 or n>1024 or
    (kind=='pairs' and (n<2 or n%2~=0)) or (kind=='range' and n~=2) then return -4 end
  local key=KEYS[index]
  if not key or string.sub(key,1,#prefix+1)~=prefix..':' or #key<=#prefix+1 or key==registry then return -4 end
  local args={}
  for j=1,n do if ARGV[offset]==nil then return -4 end; args[j]=ARGV[offset]; offset=offset+1 end
  commands[i]={cmd=cmd,key=key,args=args}; affected[key]=true
end
if offset~=#ARGV+1 then return -4 end
for key in pairs(affected) do redis.call('SADD',registry,key) end
local expand=unpack or table.unpack
for _,operation in ipairs(commands) do redis.call(operation.cmd,operation.key,expand(operation.args)) end
return 1
