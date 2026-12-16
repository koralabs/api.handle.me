-- Sequential in-memory command boundary; no Redis server, worker or real reader.
local image = assert(loadfile('stores/redis/scannerImagePrototype.lua'))
local readWithBudget = dofile('stores/redis/scannerImageReadCoordinator.lua')
local codec = dofile('stores/redis/scannerImageBuild.lua')
local pinScript = assert(loadfile('stores/redis/scannerImagePinPrototype.lua'))
local ticketScript = assert(loadfile('stores/redis/scannerImageTicketPrototype.lua'))
local tag='{api:preview}'
local lease=tag..':scanner:lease'; local pointer=tag..':scanner:active_image'
local old=tag..':image:old'; local new=tag..':image:new'; local foreign='{api:preprod}:image:new'
local db, ttl, failPointerSet, failImageSet, failTicketDel
redis = {call=function(command,key,...)
  local args={...}
  if command=='GET' then return db[key] or false end
  if command=='PTTL' then return db[key] == nil and -2 or (ttl[key] or -1) end
  if command=='EXISTS' then return db[key] == nil and 0 or 1 end
  if command=='HGET' then return db[key] and db[key][args[1]] or false end
  if command=='HSET' then db[key]=db[key] or {}; for i=1,#args,2 do db[key][args[i]]=args[i+1] end; return 1 end
  if command=='SISMEMBER' then return db[key] and db[key][args[1]] and 1 or 0 end
  if command=='SADD' then db[key]=db[key] or {}; db[key][args[1]]=true; return 1 end
  if command=='SREM' then db[key][args[1]]=nil; return 1 end
  if command=='SCARD' then local count=0; for _ in pairs(db[key] or {}) do count=count+1 end; return count end
  if command=='DEL' then
    if failTicketDel and key==tag..':scanner:image_publication' then error('modeled pending-ticket deletion failure') end
    db[key]=nil; ttl[key]=nil; return 1
  end
  if command=='SET' then
    if key==pointer and failPointerSet then error('modeled pointer write failure') end
    if key~=pointer and failImageSet then error('modeled image write failure') end
    if args[2]=='NX' and db[key] ~= nil then return false end
    db[key]=args[1]; ttl[key]=nil; return 'OK'
  end
  error('unexpected command '..command)
end}
local function reset()
  db={[lease]='owner-a',[pointer]=old,[old]='{cursor:old,handle:alice}',[old..':pins']={[old..':pins']=true}}
  ttl={[lease]=60000}; failPointerSet=false; failImageSet=false; failTicketDel=false
end
local function call(action,key,owner,expected,bytes,oldBytes)
  local candidate=key or new
  KEYS={lease,pointer,candidate,expected or old,candidate..':pins'}; ARGV={action,owner or 'owner-a',bytes or '{cursor:new,handle:bob}',oldBytes or '{cursor:old,handle:alice}'}
  return image()
end
local function read(key) return call('read',key) end
local ticketKey=tag..':scanner:image_publication'
local function ticketAction(action,owner,id,preparer,previous,candidate,oldBytes,newBytes)
  KEYS={lease,pointer,previous,candidate,candidate..':pins',ticketKey,previous..':pins',tag..':scanner:image_ack:'..id}
  ARGV={action,owner,id,preparer,oldBytes,newBytes}
  return ticketScript()
end
local n=0
local function test(name,fn) reset(); fn(); n=n+1; print('ok '..name) end
-- Invariant: readers obtain either complete old or complete new bytes, never a mix.
-- Negative control: returning the candidate image before pointer change fails the old read.
test('single pointer switches a complete image',function()
  assert(call('prepare')==1 and read(old)=='{cursor:old,handle:alice}' and read(new)==0)
  assert(call('publish')==1 and read(old)==0 and read(new)=='{cursor:new,handle:bob}')
  local delayed=tag..':image:delayed'
  assert(call('prepare',delayed)==-3 and not db[delayed] and read(new)=='{cursor:new,handle:bob}')
end)
-- Invariant: a modeled failure before the only public write preserves the old image;
-- a lost response after that write exposes the entire new image.
-- Negative control: changing the pointer before validation makes the failed write case fail.
test('modeled pointer failure and lost reply select complete images',function()
  assert(call('prepare')==1); failPointerSet=true
  local ok=pcall(call,'publish'); assert(not ok and read(old)=='{cursor:old,handle:alice}' and read(new)==0)
  local status,value=readWithBudget(function() return db[pointer] end,read,1)
  assert(status=='image' and value=='{cursor:old,handle:alice}')
  failPointerSet=false; assert(call('publish')==1) -- Model the caller losing this reply.
  assert(read(old)==0 and read(new)=='{cursor:new,handle:bob}')
  status,value=readWithBudget(function() return db[pointer] end,read,1)
  assert(status=='image' and value=='{cursor:new,handle:bob}')
end)
-- Invariant: changed ownership, stale cursor/pointer, altered image and reuse hold.
-- Removing each matching fence permits its corresponding forbidden operation.
test('lease pointer image and no-overwrite fences',function()
  assert(call('prepare')==1 and call('prepare')==-4)
  db[lease]='owner-b'; assert(call('publish')==-2 and read(old)=='{cursor:old,handle:alice}')
  db[lease]='owner-a'; db[pointer]=tag..':image:other'; assert(call('publish')==-3)
  db[pointer]=old; db[new]='tampered'; assert(call('publish')==-5 and read(old)=='{cursor:old,handle:alice}')
end)
-- Invariant: cross-network keys and expiring/missing custody cannot authorize a switch.
-- Removing namespace or PTTL checks allows the respective operation.
test('namespace and missing or expiring evidence hold',function()
  assert(call('prepare',foreign)==-1)
  assert(call('prepare')==1); ttl[new]=1; assert(call('publish')==-5 and read(old)=='{cursor:old,handle:alice}')
  ttl[new]=nil; ttl[old]=1; assert(call('publish')==-3)
  ttl[old]=nil; db[old]='changed-old'; assert(call('publish')==-3)
  db[old]=nil; assert(call('publish')==-3)
end)
-- Invariant: a switch between discovery and the atomic image read causes a
-- bounded retry, which returns the complete successor instead of stale bytes.
-- If read ignores its pointer fence, this asserts the wrong old image.
test('reader retries after a pointer switch between discovery and read',function()
  assert(call('prepare')==1)
  local calls=0
  local status,value=readWithBudget(function() return db[pointer] end,function(key)
    calls=calls+1; if calls==1 then assert(call('publish')==1) end
    return read(key)
  end,2)
  assert(status=='image' and value=='{cursor:new,handle:bob}' and calls==2)
end)
-- Invariant: repeated switches cannot cause an unbounded loop or return a mixed
-- image. Removing the attempt bound would perform an unexpected third read.
test('reader holds after its budget of successive pointer switches',function()
  assert(call('prepare')==1)
  local third=tag..':image:third'; local count=0
  local status,value=readWithBudget(function() return db[pointer] end,function(key)
    count=count+1
    if count==1 then assert(call('publish')==1)
    elseif count==2 then
      assert(call('prepare',third,'owner-a',new,'{cursor:third,handle:carol}','{cursor:new,handle:bob}')==1)
      assert(call('publish',third,'owner-a',new,'{cursor:third,handle:carol}','{cursor:new,handle:bob}')==1)
    else error('exceeded read budget') end
    return read(key)
  end,2)
  assert(status=='hold-budget-exhausted' and value==nil and count==2)
  local nextStatus,nextValue=readWithBudget(function() return db[pointer] end,read,1)
  assert(nextStatus=='image' and nextValue=='{cursor:third,handle:carol}')
end)
-- Invariant: missing or expiring pointer/image evidence holds immediately rather
-- than being mistaken for a switch. Returning 0 for these cases retries instead.
test('reader holds immediately on invalid pointer or image custody',function()
  local discoveries=0
  local discover=function() discoveries=discoveries+1; return old end
  ttl[pointer]=1
  assert(readWithBudget(discover,read,3)=='hold-invalid-image' and discoveries==1)
  ttl[pointer]=nil; ttl[old]=1; discoveries=0
  assert(readWithBudget(discover,read,3)=='hold-invalid-image' and discoveries==1)
  ttl[old]=nil; db[old]=nil; discoveries=0
  assert(readWithBudget(discover,read,3)=='hold-invalid-image' and discoveries==1)
  db[pointer]=nil; discoveries=0
  assert(readWithBudget(discover,read,3)=='hold-invalid-image' and discoveries==1)
end)
-- Invariant: invalid budgets and unknown callback outcomes never become images.
-- Treating nil, false or thrown errors as successful reads violates these assertions.
test('reader holds on malformed or uncertain boundary replies',function()
  local unused=function() error('must not execute') end
  assert(readWithBudget(unused,unused,0)=='hold-invalid-budget')
  assert(readWithBudget(unused,unused,9)=='hold-invalid-budget')
  assert(readWithBudget(function() return nil end,unused,1)=='hold-discovery-unknown')
  assert(readWithBudget(function() return old end,function() error('lost response') end,1)=='hold-read-unknown')
  assert(readWithBudget(function() return old end,function() return false end,1)=='hold-read-unknown')
end)
-- Invariant: a modeled complete supplied base is preserved, changes applied,
-- and cursor/root travel with the selected image. Omitting an unchanged record,
-- deletion or metadata update causes an observable decoded-image mismatch.
test('constructed image preserves base and publishes one consistent image',function()
  local base={{key='utxo:spent',kind='hash',value='owner-A'},{key='handle:alice',kind='hash',value='alice'},
    {key='opaque',kind='string',value='a\0:b'}}
  local oldMeta={generation='g1',cursorHash=string.rep('a',64),cursorSlot=10,root=string.rep('b',64)}
  local nextMeta={generation='g1',cursorHash=string.rep('c',64),cursorSlot=11,root=string.rep('d',64)}
  local before=codec.build(base,{},oldMeta)
  local changes={{op='delete',key='utxo:spent'},{op='put',key='utxo:new',kind='hash',value='owner-B'}}
  local after=codec.build(base,changes,nextMeta)
  -- Ordering of the supplied complete base cannot change the image.
  assert(before==codec.build({base[3],base[1],base[2]}, {}, oldMeta))
  db[old]=before
  assert(call('prepare',new,'owner-a',old,after,before)==1)
  failPointerSet=true; assert(not pcall(call,'publish',new,'owner-a',old,after,before))
  local status,bytes=readWithBudget(function() return db[pointer] end,read,1)
  local meta,records=codec.decode(bytes)
  assert(status=='image' and meta.cursorSlot==10 and meta.cursorHash==oldMeta.cursorHash and #records==3)
  assert(records[1].key=='handle:alice' and records[1].kind=='hash' and records[1].value=='alice')
  assert(records[2].key=='opaque' and records[2].kind=='string' and records[2].value=='a\0:b')
  assert(records[3].key=='utxo:spent' and records[3].kind=='hash' and records[3].value=='owner-A')
  failPointerSet=false; assert(call('publish',new,'owner-a',old,after,before)==1)
  status,bytes=readWithBudget(function() return db[pointer] end,read,1); meta,records=codec.decode(bytes)
  assert(status=='image' and meta.cursorSlot==11 and meta.cursorHash==nextMeta.cursorHash and meta.root==nextMeta.root and #records==3)
  assert(records[1].key=='handle:alice' and records[1].kind=='hash' and records[1].value=='alice')
  assert(records[2].key=='opaque' and records[2].kind=='string' and records[2].value=='a\0:b')
  assert(records[3].key=='utxo:new' and records[3].kind=='hash' and records[3].value=='owner-B')
end)
-- Invariant: ambiguous records, malformed changes and truncated bytes hold.
-- Removing a uniqueness, type or length check allows the corresponding input.
test('image builder rejects ambiguous and incomplete caller input',function()
  local m={generation='g1',cursorHash=string.rep('a',64),cursorSlot=10,root=string.rep('b',64)}
  local x={key='a',kind='string',value='x'}
  assert(not pcall(codec.build,{x,x},{},m))
  assert(not pcall(codec.build,{x},{{op='put',key='a',kind='list',value='x'}},m))
  assert(not pcall(codec.build,{x},{{op='delete',key='a'},{op='delete',key='a'}},m))
  assert(not pcall(codec.build,{x},{},{generation='g1',cursorHash='bad',cursorSlot=10,root=m.root}))
  local encoded=codec.build({x},{},m)
  assert(not pcall(codec.decode,encoded:sub(1,-2)))
  assert(not pcall(codec.decode,encoded..'extra'))
end)
-- Invariant: a reader pinned on the old constructed image stays consistent
-- through the real modeled pointer switch, and collection waits for its release.
-- Removing the registry membership check lets collection erase the pinned image.
test('image preparation switch pinned reader and collection compose',function()
  local readerKey=old..':pin:reader-a'
  local function pinAction(action)
    KEYS={pointer,old,old..':pins',readerKey,db[pointer],ticketKey}; ARGV={action,'reader-token'}
    return pinScript()
  end
  local oldMeta={generation='g1',cursorHash=string.rep('a',64),cursorSlot=10,root=string.rep('b',64)}
  local newMeta={generation='g1',cursorHash=string.rep('c',64),cursorSlot=11,root=string.rep('d',64)}
  local base={{key='handle:alice',kind='hash',value='alice-owner-a'}, {key='utxo:old',kind='hash',value='owner-a'}}
  local before=codec.build(base,{},oldMeta)
  local after=codec.build(base,{{op='put',key='handle:alice',kind='hash',value='alice-owner-b'},
      {op='delete',key='utxo:old'},{op='put',key='utxo:new',kind='hash',value='owner-b'}},newMeta)
  db[old]=before
  assert(call('prepare',new,'owner-a',old,after,before)==1 and db[new..':pins'][new..':pins'])
  assert(pinAction('pin')==1)
  assert(call('publish',new,'owner-a',old,after,before)==1) -- Model a lost reply.
  local oldRead=pinAction('read'); local newRead=read(new)
  local oldDecoded,oldRecords=codec.decode(oldRead); local newDecoded,newRecords=codec.decode(newRead)
  assert(oldRead==before and oldDecoded.cursorSlot==10 and oldRecords[1].value=='alice-owner-a' and oldRecords[2].key=='utxo:old')
  assert(newRead==after and newDecoded.cursorSlot==11 and newRecords[1].value=='alice-owner-b' and newRecords[2].key=='utxo:new' and newRecords[2].value=='owner-b')
  assert(pinAction('collect')==-2 and db[old]==before)
  assert(pinAction('release')==1 and pinAction('collect')==1 and not db[old])
  assert(read(new)==after and db[new..':pins'][new..':pins'])
end)
-- Invariant: a former owner's delayed publication cannot switch after lease takeover.
-- Removing the lease fence publishes the candidate despite the new owner.
test('lease takeover holds the prepared image without switching',function()
  assert(call('prepare')==1); db[lease]='owner-b'
  assert(call('publish')==-2 and db[pointer]==old and read(old)=='{cursor:old,handle:alice}')
  assert(db[new]=='{cursor:new,handle:bob}' and db[new..':pins'][new..':pins'])
end)
-- Invariant: lost registry evidence never authorizes candidate publication,
-- and a failed private image write leaves a registry that blocks reuse.
-- Dropping the sentinel check would publish these incomplete candidates.
test('candidate registry evidence is required before switch',function()
  failImageSet=true; assert(not pcall(call,'prepare'))
  assert(db[new..':pins'][new..':pins'] and not db[new])
  failImageSet=false; assert(call('prepare')==-4 and read(old)=='{cursor:old,handle:alice}')
  reset(); assert(call('prepare')==1)
  db[new..':pins']=nil
  assert(call('publish')==-5 and read(old)=='{cursor:old,handle:alice}')
  assert(call('prepare')==-4 and db[new]=='{cursor:new,handle:bob}')
end)
-- Invariant: the ticket, immutable image, pinned reader and collector select a
-- complete old or new constructed image while publication is uncertain.
-- Removing the ticket/GC interlock or image byte comparison breaks this test.
test('constructed ticketed publication survives failures and reconciles a pinned reader',function()
  local meta1={generation='g1',cursorHash=string.rep('a',64),cursorSlot=10,root=string.rep('b',64)}
  local meta2={generation='g1',cursorHash=string.rep('c',64),cursorSlot=11,root=string.rep('d',64)}
  local base={{key='handle:alice',kind='hash',value='owner-a'},{key='utxo:old',kind='hash',value='owner-a'}}
  local before=codec.build(base,{},meta1)
  local after=codec.build(base,{{op='put',key='handle:alice',kind='hash',value='owner-b'},
    {op='delete',key='utxo:old'},{op='put',key='utxo:new',kind='hash',value='owner-b'}},meta2)
  local reader=old..':pin:reader-a'
  local function pin(action)
    KEYS={pointer,old,old..':pins',reader,db[pointer],ticketKey}; ARGV={action,'reader-token'}
    return pinScript()
  end
  db[old]=before
  assert(call('prepare',new,'owner-a',old,after,before)==1)
  assert(ticketAction('prepare','owner-a','ticket-a','owner-a',old,new,before,after)==1)
  assert(pin('pin')==1)
  db[new]=after..'tampered'
  assert(ticketAction('publish','owner-a','ticket-a','owner-a',old,new,before,after)==-4 and read(old)==before)
  db[new]=after; failPointerSet=true
  assert(not pcall(ticketAction,'publish','owner-a','ticket-a','owner-a',old,new,before,after))
  local status,bytes=readWithBudget(function() return db[pointer] end,read,1)
  local m,records=codec.decode(bytes)
  assert(status=='image' and m.cursorSlot==10 and m.root==meta1.root and records[1].value=='owner-a' and records[2].key=='utxo:old')
  failPointerSet=false
  assert(ticketAction('publish','owner-a','ticket-a','owner-a',old,new,before,after)==1) -- Modeled lost reply.
  local pinned=pin('read'); status,bytes=readWithBudget(function() return db[pointer] end,read,1)
  local pm,pr=codec.decode(pinned); m,records=codec.decode(bytes)
  assert(pm.cursorSlot==10 and pr[1].value=='owner-a' and pr[2].key=='utxo:old')
  assert(status=='image' and m.cursorSlot==11 and m.root==meta2.root and records[1].value=='owner-b' and records[2].key=='utxo:new')
  assert(pin('release')==1 and pin('collect')==-2 and db[old]==before)
  db[lease]='owner-b'
  assert(ticketAction('reconcile','owner-b','ticket-a','owner-a',old,new,before,after)==1)
  assert(ticketAction('ack','owner-b','ticket-a','owner-a',old,new,before,after)==1)
  assert(pin('collect')==1 and not db[old] and read(new)==after)
  assert(ticketAction('ack','owner-b','ticket-a','owner-a',old,new,before,after)==1) -- Modeled lost ack reply.
end)
-- Invariant: a durable exact-image ticket survives a lost publication reply and
-- lets a successor acknowledge only the proven switched image, then publish the
-- next one. Removing ticket checks or the lease fence breaks a hold assertion.
test('ticket-bound successive publications reconcile a lost reply and successor',function()
  local before='{cursor:old,handle:alice}'; local after='{cursor:new,handle:bob}'
  assert(call('prepare')==1)
  assert(ticketAction('prepare','owner-a','ticket-a','owner-a',old,new,before,after)==1)
  assert(ticketAction('prepare','owner-a','ticket-b','owner-a',old,new,before,after)==-3)
  assert(ticketAction('publish','owner-a','ticket-a','owner-a',old,new,before,after)==1) -- Model lost reply.
  assert(db[ticketKey] and read(new)==after)
  local reader=old..':pin:reader-a'
  KEYS={pointer,old,old..':pins',reader,new,ticketKey}; ARGV={'collect','reader-token'}
  assert(pinScript()==-2 and db[old]==before) -- No pins remain; the ticket alone holds GC.
  db[lease]='owner-b'
  assert(ticketAction('ack','owner-a','ticket-a','owner-a',old,new,before,after)==-2 and db[ticketKey])
  assert(ticketAction('reconcile','owner-b','wrong-ticket','owner-a',old,new,before,after)==-3 and db[ticketKey])
  assert(ticketAction('reconcile','owner-b','ticket-a','owner-a',old,new,before,after)==1)
  assert(ticketAction('ack','owner-b','ticket-a','owner-a',old,new,before,after)==1 and not db[ticketKey])
  KEYS={pointer,old,old..':pins',reader,new,ticketKey}; ARGV={'collect','reader-token'}
  assert(pinScript()==1 and not db[old] and read(new)==after)
  -- A lost acknowledgement reply is reconciled by the retained exact receipt,
  -- even after the predecessor was collected; it says nothing about current image health.
  assert(ticketAction('ack','owner-b','ticket-a','owner-a',old,new,before,after)==1 and read(new)==after)
  local receipt=tag..':scanner:image_ack:ticket-a'; db[receipt].newBytes='tampered'
  assert(ticketAction('ack','owner-b','ticket-a','owner-a',old,new,before,after)==-6 and db[receipt])
  db[receipt].newBytes=after; ttl[receipt]=1
  assert(ticketAction('ack','owner-b','ticket-a','owner-a',old,new,before,after)==-6)
  ttl[receipt]=nil; local saved=db[receipt]; db[receipt]=nil
  assert(ticketAction('ack','owner-b','ticket-a','owner-a',old,new,before,after)==-3)
  db[receipt]=saved
  local third=tag..':image:third'; local final='{cursor:third,handle:carol}'
  assert(call('prepare',third,'owner-b',new,final,after)==1)
  assert(ticketAction('prepare','owner-b','ticket-b','owner-b',new,third,after,final)==1)
  local successor=db[ticketKey]
  successor.id=nil
  assert(ticketAction('ack','owner-b','ticket-a','owner-a',old,new,before,after)==-3 and db[ticketKey]==successor)
  successor.id='ticket-b'; ttl[ticketKey]=1
  assert(ticketAction('ack','owner-b','ticket-a','owner-a',old,new,before,after)==-3 and db[ticketKey]==successor)
  ttl[ticketKey]=nil
  assert(ticketAction('ack','owner-b','ticket-a','owner-a',old,new,before,after)==1 and db[ticketKey]==successor and successor.id=='ticket-b')
  assert(ticketAction('reconcile','owner-b','ticket-a','owner-a',old,new,before,after)==2 and db[ticketKey]==successor)
  assert(ticketAction('publish','owner-b','ticket-b','owner-b',new,third,after,final)==1)
  assert(ticketAction('ack','owner-b','ticket-a','owner-a',old,new,before,after)==1 and db[ticketKey]==successor and read(third)==final)
  assert(ticketAction('ack','owner-b','ticket-b','owner-b',new,third,after,final)==1 and read(third)==final)
  assert(ticketAction('ack','owner-b','ticket-a','owner-a',old,new,before,after)==1 and read(third)==final)
  assert(ticketAction('prepare','owner-b','ticket-a','owner-b',new,third,after,final)==-3)
end)
-- Invariant: if acknowledgement fails after writing its receipt, the pending
-- ticket still blocks collection until a current owner completes cleanup.
-- Omitting the ticket/GC interlock removes the predecessor too soon.
test('partial acknowledgement retains ticket until successor finishes',function()
  local before='{cursor:old,handle:alice}'; local after='{cursor:new,handle:bob}'
  assert(call('prepare')==1)
  assert(ticketAction('prepare','owner-a','ticket-a','owner-a',old,new,before,after)==1)
  assert(ticketAction('publish','owner-a','ticket-a','owner-a',old,new,before,after)==1)
  failTicketDel=true
  assert(not pcall(ticketAction,'ack','owner-a','ticket-a','owner-a',old,new,before,after))
  local receipt=tag..':scanner:image_ack:ticket-a'
  assert(db[receipt] and db[ticketKey] and db[old]==before)
  local reader=old..':pin:reader-a'; KEYS={pointer,old,old..':pins',reader,new,ticketKey}; ARGV={'collect','reader-token'}
  assert(pinScript()==-2 and db[old]==before)
  db[lease]='owner-b'; failTicketDel=false
  db[ticketKey].newBytes='mismatch'
  assert(ticketAction('ack','owner-b','ticket-a','owner-a',old,new,before,after)==-3 and db[ticketKey])
  db[ticketKey].newBytes=after
  assert(ticketAction('reconcile','owner-b','ticket-a','owner-a',old,new,before,after)==2 and db[ticketKey])
  assert(ticketAction('ack','owner-b','ticket-a','owner-a',old,new,before,after)==1 and not db[ticketKey])
  KEYS={pointer,old,old..':pins',reader,new,ticketKey}; ARGV={'collect','reader-token'}
  assert(pinScript()==1 and not db[old] and read(new)==after)
end)
-- Invariant: a successor cannot resolve a ticket by assuming an old cursor means
-- failure, nor acknowledge changed image or partial ticket evidence.
-- Removing the exact ticket/image checks would accept one of these mutations.
test('ticket uncertainty and inconsistent evidence retain the marker',function()
  local before='{cursor:old,handle:alice}'; local after='{cursor:new,handle:bob}'
  assert(call('prepare')==1)
  assert(ticketAction('prepare','owner-a','ticket-a','owner-a',old,new,before,after)==1)
  db[lease]='owner-b'
  assert(ticketAction('publish','owner-a','ticket-a','owner-a',old,new,before,after)==-2)
  assert(ticketAction('publish','owner-b','ticket-a','owner-a',old,new,before,after)==-5)
  assert(ticketAction('reconcile','owner-b','ticket-a','owner-a',old,new,before,after)==0)
  assert(ticketAction('ack','owner-b','ticket-a','owner-a',old,new,before,after)==0 and db[ticketKey])
  db[pointer]=new; db[new]='changed'
  assert(ticketAction('reconcile','owner-b','ticket-a','owner-a',old,new,before,after)==-4 and db[ticketKey])
  db[new]=after; db[ticketKey].newBytes='wrong'
  assert(ticketAction('ack','owner-b','ticket-a','owner-a',old,new,before,after)==-3 and db[ticketKey])
  db[ticketKey]={id='partial'}
  assert(ticketAction('prepare','owner-b','ticket-b','owner-b',old,new,before,after)==-3 and db[ticketKey].id=='partial')
  assert(db[pointer]==new and read(new)==after)
end)
print(n..' tests passed')
