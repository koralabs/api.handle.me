-- Sequential fake Redis boundary for offline replay tests; not a Redis emulator.
local runBatch=assert(loadfile('stores/redis/snapshotStageBatch.lua'))
local runSeal=assert(loadfile('stores/redis/snapshotSealKeyInventory.lua'))
local tag='{api:preview}'
local ticket=tag..':snapshot_loader:publication_pending'
local lease=tag..':scanner:lease'
local loader=tag..':snapshot_loader:owner'
local reservation=tag..':snapshot_loader:used_prefixes'
local prefix='stage:'..tag..':loader-a'
local registry=prefix..':__registry'
local function fresh()
  return {[ticket]={id='ticket-a',scanner='scanner-a',loader='loader-a',state='prepared',stagePrefix=prefix,generationPresent='1',generation='gen-a'},
    [lease]='scanner-a',[loader]='loader-a',[registry]={[registry]=true},[reservation]={[prefix]=true}}
end
local function run(operations,db,failAt,existingTypes)
  local writes=0
  local types=existingTypes or {}
  redis={call=function(cmd,key,...)
    local a={...}
    if cmd=='GET' then return db[key] or false end
    if cmd=='PTTL' then return db[key] and ((key==lease or key==loader) and 60000 or -1) or -2 end
    if cmd=='HGET' then return db[key] and db[key][a[1]] or false end
    if cmd=='SISMEMBER' then return db[key] and db[key][a[1]] and 1 or 0 end
    if cmd=='SADD' and key==registry then db[key][a[1]]=true; return 1 end
    writes=writes+1
    if failAt and writes==failAt then error('modeled data write failure') end
    local kind=cmd=='HSET' and 'hash' or (cmd=='SADD' or cmd=='SREM') and 'set' or 'zset'
    if db[key] then assert(types[key]==kind,'fake wrong-type error') end
    if cmd=='HSET' or cmd=='SADD' or cmd=='ZADD' then types[key]=kind end
    if cmd=='HSET' then db[key]=db[key] or {}; for i=1,#a,2 do db[key][a[i]]=a[i+1] end; return 1 end
    if cmd=='SADD' then db[key]=db[key] or {}; for _,v in ipairs(a) do db[key][v]=true end; return 1 end
    if cmd=='SREM' or cmd=='ZREM' then if db[key] then for _,v in ipairs(a) do db[key][v]=nil end end; return 1 end
    if cmd=='ZADD' then db[key]=db[key] or {}; for i=1,#a,2 do db[key][a[i+1]]=tonumber(a[i]) end; return 1 end
    if cmd=='ZREMRANGEBYSCORE' or cmd=='ZREMRANGEBYRANK' then
      -- Fixture replay uses this only against a previously empty private zset.
      assert(not db[key] or not next(db[key]),'fake range is not a general Redis implementation'); return 0
    end
    error('unexpected command '..cmd)
  end}
  KEYS={ticket,lease,loader,registry,reservation}; ARGV={'ticket-a','scanner-a','loader-a',tostring(#operations)}
  local seen={}
  for _,op in ipairs(operations) do
    local key=prefix..op.key
    local index=seen[key]
    if not index then KEYS[#KEYS+1]=key; index=#KEYS; seen[key]=index end
    ARGV[#ARGV+1]=op.cmd; ARGV[#ARGV+1]=tostring(index); ARGV[#ARGV+1]=tostring(#op.args)
    for _,value in ipairs(op.args) do ARGV[#ARGV+1]=value end
  end
  local ok,result=pcall(runBatch)
  return ok,result,seen,writes,types
end
local function fakeDump(kind,values)
  local fields={}; for field in pairs(values) do fields[#fields+1]=field end; table.sort(fields)
  local items={kind}; for _,field in ipairs(fields) do items[#items+1]=#field..':'..field..'='..tostring(values[field]) end
  return table.concat(items,'|')
end
local function seal(db,types,keys,kinds,dumps,generation)
  redis={call=function(cmd,key,...)
    local a={...}
    if cmd=='GET' then return db[key] or false end
    if cmd=='PTTL' then return db[key] and ((key==lease or key==loader) and 60000 or -1) or -2 end
    if cmd=='HGET' then return db[key] and db[key][a[1]] or false end
    if cmd=='SISMEMBER' then return db[key] and db[key][a[1]] and 1 or 0 end
    if cmd=='SCARD' then local n=0; for _ in pairs(db[key] or {}) do n=n+1 end; return n end
    if cmd=='TYPE' then return {ok=db[key] and types[key] or 'none'} end
    if cmd=='DUMP' then return db[key] and fakeDump(types[key],db[key]) or false end
    if cmd=='HSET' then for i=1,#a,2 do db[key][a[i]]=a[i+1] end; return 1 end
    error('unexpected seal command '..cmd)
  end}
  KEYS={ticket,lease,loader,registry,reservation}; ARGV={'ticket-a','scanner-a','loader-a','1',generation or 'gen-a',tostring(#keys)}
  for i,key in ipairs(keys) do KEYS[#KEYS+1]=key; ARGV[#ARGV+1]=kinds[i]; ARGV[#ARGV+1]=dumps[i] end
  return runSeal()
end
return function(operations,expected,batches)
  assert(#operations>0)
  local db=fresh(); local keys,types={},{}
  for _,batch in ipairs(batches or {operations}) do
    local ok,result,affected=run(batch,db,nil,types)
    assert(ok and result==1,'captured mixed replay rejected')
    for key in pairs(affected) do keys[key]=true end
  end
  for key in pairs(keys) do assert(db[registry][key],'captured key not registered') end
  local first=operations[1]; assert(first and db[prefix..first.key],'first write missing')
  if expected then
    local function compare()
      local expectedKeys={}
      for _,entry in ipairs(expected) do
        local key=prefix..entry.key; expectedKeys[key]=true
        assert(types[key]==entry.kind and type(db[key])=='table','staged key type mismatch: '..key)
        for field,value in pairs(entry.values) do assert(db[key][field]==value,'staged value mismatch: '..key..' / '..field) end
        for field in pairs(db[key]) do assert(entry.values[field]~=nil,'unexpected staged field: '..key..' / '..field) end
      end
      for key in pairs(types) do assert(expectedKeys[key],'unexpected staged key: '..key) end
    end
    compare()
    -- Negative control: the complete-state comparison detects one missing value.
    local changed=false
    for _,entry in ipairs(expected) do
      local field=next(entry.values)
      if field then
        local key=prefix..entry.key; local original=db[key][field]; db[key][field]=nil
        assert(not pcall(compare),'omitted value escaped comparison'); db[key][field]=original; changed=true; break
      end
    end
    assert(changed,'no nonempty staged record to check')
  end
  local broken={}; for i,op in ipairs(operations) do broken[i]=op end
  broken[#broken+1]={cmd='SET',key=':unsupported',args={'value'}}
  local bad=fresh(); local badOk,badResult,badKeys,badWrites=run(broken,bad)
  assert(badOk and badResult==-4 and badWrites==0)
  -- Unsupported operations are rejected before any data key is registered.
  for key in pairs(badKeys) do assert(not bad[registry][key] and not bad[key]) end
  local stale=fresh(); stale[lease]='scanner-b'
  local staleOk,staleResult,staleKeys,staleWrites=run(operations,stale)
  assert(staleOk and staleResult==0 and staleWrites==0)
  for key in pairs(staleKeys) do assert(not stale[registry][key] and not stale[key]) end
  local partial=fresh(); local partialOk,_,partialKeys=run(operations,partial,2)
  assert(not partialOk and partial[ticket].state=='prepared','modeled error must retain ticket')
  for key in pairs(partialKeys) do assert(partial[registry][key],'partial error lost key registration') end
  partial[ticket].state='aborted'; local lateOk,lateResult=run(operations,partial)
  assert(lateOk and lateResult==-2,'late writes must hold')
  -- The expected state comes from the independently captured fake transport, not this database.
  local inventory,kinds,dumps={}, {}, {}
  local expectedByKey={}; for _,entry in ipairs(expected or {}) do expectedByKey[prefix..entry.key]=entry end
  for key in pairs(keys) do inventory[#inventory+1]=key end; table.sort(inventory)
  local absent=0
  for i,key in ipairs(inventory) do
    local entry=expectedByKey[key]
    if expected and not entry then kinds[i]='none'; dumps[i]=''; absent=absent+1
    elseif entry then kinds[i]=entry.kind; dumps[i]=fakeDump(entry.kind,entry.values)
    elseif db[key] then kinds[i]=types[key]; dumps[i]=fakeDump(types[key],db[key])
    else kinds[i]='none'; dumps[i]=''; absent=absent+1 end
  end
  assert(absent>0,'expected an absent registered removal target')
  assert(seal(db,types,inventory,kinds,dumps)==1,'captured inventory failed to seal')
  assert(seal(db,types,inventory,kinds,dumps)==2,'exact lost seal reply not reconciled')
  for i,key in ipairs(inventory) do
    if kinds[i]=='none' then
      db[key]={resurrected=true}; types[key]='set'
      assert(seal(db,types,inventory,kinds,dumps)==-4,'resurrected absent target accepted')
      db[key]=nil; types[key]=nil; break
    end
  end
  -- A separate fully populated synthetic inventory exercises rejection before sealing.
  local sample=fresh(); local ops={{cmd='HSET',key=':a',args={'field','one'}},{cmd='SADD',key=':b',args={'member'}}}
  local ok,_,_,_,sampleTypes=run(ops,sample); assert(ok)
  local sampleKeys={prefix..':a',prefix..':b'}
  local sampleDumps={fakeDump('hash',sample[sampleKeys[1]]),fakeDump('set',sample[sampleKeys[2]])}
  assert(seal(sample,sampleTypes,{sampleKeys[1]},{'hash'},{sampleDumps[1]})==-4,'omission accepted')
  assert(seal(sample,sampleTypes,sampleKeys,{'hash','hash'},sampleDumps)==-4,'wrong type accepted')
  assert(seal(sample,sampleTypes,sampleKeys,{'hash','set'},sampleDumps,'gen-b')==-2,'generation mismatch accepted')
  sample[sampleKeys[1]].field='altered'
  assert(seal(sample,sampleTypes,sampleKeys,{'hash','set'},sampleDumps)==-4,'altered value accepted')
  sample[sampleKeys[1]].field='one'
  assert(seal(sample,sampleTypes,sampleKeys,{'hash','set'},sampleDumps)==1 and sample[ticket].state=='inventory-sealed')
  local afterOk,afterResult=run(ops,sample); assert(afterOk and afterResult==-2,'late write after seal accepted')
  assert(seal(sample,sampleTypes,sampleKeys,{'hash','set'},sampleDumps)==2,'exact retry did not reconcile')
  sample[sampleKeys[1]].field='altered'
  assert(seal(sample,sampleTypes,sampleKeys,{'hash','set'},sampleDumps)==-4,'altered sealed value accepted')
  print('captured replay sealed including '..absent..' absent targets; unsupported, partial and late controls held')
  return db,prefix
end
