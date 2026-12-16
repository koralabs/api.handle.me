-- Sequential fake Redis command boundary; no real concurrent readers or server.
local run=assert(loadfile('stores/redis/scannerImagePinPrototype.lua'))
local tag='{api:preview}'; local pointer=tag..':scanner:active_image'
local old=tag..':image:old'; local new=tag..':image:new'
local registry=old..':pins'; local pin=old..':pin:reader-a'
local db, ttl, failSet, failRemove
redis={call=function(command,key,...)
  local a={...}
  if command=='GET' then assert(type(db[key])~='table'); return db[key] or false end
  if command=='PTTL' then return db[key]==nil and -2 or (ttl[key] or -1) end
  if command=='EXISTS' then return db[key]~=nil and 1 or 0 end
  if command=='SISMEMBER' then return db[key] and db[key][a[1]] and 1 or 0 end
  if command=='SCARD' then local count=0; for _ in pairs(db[key] or {}) do count=count+1 end; return count end
  if command=='SADD' then db[key]=db[key] or {}; db[key][a[1]]=true; return 1 end
  if command=='SREM' then if failRemove then error('modeled interrupted release') end; db[key][a[1]]=nil; return 1 end
  if command=='SET' then
    if failSet then error('modeled failed pin write') end
    if a[2]=='NX' and db[key]~=nil then return false end
    db[key]=a[1]; return 'OK'
  end
  if command=='DEL' then local existed=db[key]~=nil; db[key]=nil; return existed and 1 or 0 end
  error('unexpected command '..command)
end}
local function reset()
  db={[pointer]=old,[old]='old-complete',[new]='new-complete',[registry]={[registry]=true}}
  ttl={}; failSet=false; failRemove=false
end
local function act(action,token,key,current)
  KEYS={pointer,old,registry,key or pin,current or db[pointer],tag..':scanner:image_publication'}; ARGV={action,token or 'reader-secret'}
  return run()
end
local n=0
local function test(name,fn) reset(); fn(); n=n+1; print('ok '..name) end
-- Invariant: a reader pinned before a switch keeps its entire old image and GC
-- cannot remove it. Ignoring the registry lets collection invalidate that read.
test('pinned reader survives switch and blocks collection',function()
  assert(act('pin')==1 and act('read')=='old-complete')
  db[pointer]=new
  assert(act('read')=='old-complete' and act('collect')==-2 and db[old]=='old-complete')
  assert(act('release','wrong-owner')==-2 and act('read')=='old-complete')
  assert(act('release')==1 and act('collect')==1 and not db[old] and db[new]=='new-complete')
  assert(act('read')==-2 and db[registry][registry])
end)
-- Invariant: an unconfirmed pin must either block GC or be unable to read; a
-- delayed old-generation request cannot pin after the switch. Skipping initial
-- registration makes the modeled SET error permit collection.
test('lost pin reply, delayed pin and failed pin write are conservative',function()
  assert(act('pin')==1) -- The caller may lose this result; the registry survives.
  db[pointer]=new; assert(act('collect')==-2 and act('read')=='old-complete')
  assert(act('pin','another',''..old..':pin:reader-b')==0 and not db[old..':pin:reader-b'])
  reset(); failSet=true; assert(not pcall(act,'pin'))
  assert(db[registry][pin] and not db[pin]); db[pointer]=new
  assert(act('collect')==-2 and db[old]=='old-complete')
end)
-- Invariant: an error between pin deletion and registry removal retains an
-- orphan, so GC cannot erase the image. Reversing that order fails the check.
test('interrupted release retains a collection barrier',function()
  assert(act('pin')==1); db[pointer]=new; failRemove=true
  assert(not pcall(act,'release') and not db[pin] and db[registry][pin])
  assert(act('collect')==-2 and db[old]=='old-complete')
end)
-- Invariant: collection needs the intact sentinel and a valid current image;
-- pointer/key substitution, expiry or missing evidence must hold.
test('collection and pins reject incomplete or cross-namespace evidence',function()
  assert(act('collect')==-2)
  db[pointer]=new; db[registry]=nil; assert(act('collect')==-2 and db[old])
  db[registry]={[registry]=true}; ttl[registry]=1; assert(act('collect')==-2)
  ttl[registry]=nil; db[new]=nil; assert(act('collect')==-2)
  db[new]=''; assert(act('collect')==-2 and db[old]=='old-complete')
  local malformed=tag..':image:new:unexpected'; db[malformed]='present'; db[pointer]=malformed
  assert(act('collect')==-2 and db[old]=='old-complete')
  db[pointer]=new; db[new]='new-complete'; assert(act('collect','reader-secret',tag..':image:other:pin:x')==-1)
end)
print(n..' tests passed')
