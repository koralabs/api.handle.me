-- Execute the actual unwired PUBLISH script with a sequential in-memory Redis
-- boundary. This models an injected command error; it is not a Redis/OOM test.
local file = assert(io.open('stores/redis/blockProjection.ts', 'r'))
local source = file:read('*a'); file:close()
local script = assert(source:match('const PUBLISH = `([%s%S]-)`;'))
local run = assert(load(script, 'blockProjection PUBLISH', 't', _ENV))
local reconcile = assert(load(assert(source:match('const RECONCILE = `([%s%S]-)`;')), 'blockProjection RECONCILE', 't', _ENV))
local fenceFinalization = assert(load(assert(source:match('const FENCE_FINALIZATION = `([%s%S]-)`;')), 'blockProjection FENCE_FINALIZATION', 't', _ENV))
local db, kinds, failRename
local original = { 'live-one', 'live-two' }
local prefix = 'draft'
local payload = {
  owner='scanner', ticket='ticket', snapshotGeneration='generation',
  start={hash='head', slot=10}, block={hash='next', slot=11}, tip={hash='tip', slot=12},
  reads={}, writes=original, rootDraft='root-draft', prefix=prefix, clearPending=false
}
cjson = {decode=function() return payload end}
cmsgpack = {pack=function(value) return value[1] .. ':' .. tostring(value[2]) end}
KEYS = {'lease', 'metrics', 'snapshot-owner', 'generation', 'ledger', 'observed', 'undo-draft', 'undo-live', 'pending-root', 'publication'}
ARGV = {'payload', 'undo-header'}
redis = {error_reply=function(message) return {err=message} end, call=function(command, key, ...)
  local args = {...}
  if command == 'GET' then return db[key] or false end
  if command == 'PTTL' then return key == 'lease' and 10000 or -1 end
  if command == 'TYPE' then return {ok=kinds[key] or 'none'} end
  if command == 'EXISTS' then return db[key] ~= nil and 1 or 0 end
  if command == 'HGET' then return db[key] and db[key][args[1]] or false end
  if command == 'ZSCORE' then return db[key] and db[key][args[1]] or false end
  if command == 'HSET' then
    kinds[key]='hash'; db[key]=db[key] or {}
    for i=1,#args,2 do db[key][args[i]]=args[i+1] end
    return 1
  end
  if command == 'RENAME' then
    if key == failRename then error('modeled runtime error on RENAME') end
    assert(db[key] ~= nil, 'missing source')
    db[args[1]], kinds[args[1]] = db[key], kinds[key]
    db[key], kinds[key] = nil, nil
    return 'OK'
  end
  if command == 'DEL' then db[key]=nil; kinds[key]=nil; return 1 end
  if command == 'ZADD' then
    kinds[key]='zset'; db[key]=db[key] or {}; db[key][args[2]]=args[1]; return 1
  end
  error('unexpected Redis command '..command)
end}
local function reset()
  db={lease='scanner', generation='generation', publication='ticket',
    metrics={currentBlockHash='head',currentSlot='10'},
    ['root-draft']=string.rep('a',64), ['live-one']='old-one', ['live-two']='old-two',
    ['draft:key:live-one']='new-one', ['draft:key:live-two']='new-two',
    ['undo-draft']={['live-one']='old-one', ['live-two']='old-two'}}
  kinds={lease='string', generation='string', publication='string', metrics='hash',
    ['root-draft']='string', ['live-one']='string', ['live-two']='string',
    ['draft:key:live-one']='string', ['draft:key:live-two']='string', ['undo-draft']='hash'}
  failRename=nil
end
-- Invariant: the complete modeled success moves both effects, undo, ledger and cursor.
-- Negative control: omitting either RENAME or the metrics HSET breaks its assertion.
reset(); assert(run()==1)
assert(db['live-one']=='new-one' and db['live-two']=='new-two')
assert(db['undo-live'].header=='undo-header' and db.ledger.next==11)
assert(db.metrics.currentBlockHash=='next' and db.metrics.currentSlot==11 and db.publication=='ticket')
print('ok complete modeled publication')
-- Invariant under investigation: scripts do not roll back writes on command errors.
-- Injecting failure before the second public RENAME demonstrates a mixed image;
-- moving all effects behind an actual atomic image switch would invalidate it.
reset(); failRename='draft:key:live-two'
local ok, err = pcall(run)
assert(not ok and string.find(err,'modeled runtime error',1,true))
assert(db['live-one']=='new-one' and db['live-two']=='old-two')
assert(db['draft:key:live-two']=='new-two' and db['undo-draft'].header=='undo-header' and not db['undo-live'])
assert(db.metrics.currentBlockHash=='head' and db.metrics.currentSlot=='10' and db.publication=='ticket')
-- Actual reconciliation does not mistake the old cursor for a completed publish,
-- and actual finalization refuses to cross the retained ticket.
KEYS={'generation','metrics','ledger','undo-live','snapshot-owner','lease','publication','observed','undo-draft'}
ARGV={'payload','',prefix}
assert(reconcile()==0 and db.publication=='ticket')
KEYS={'lease','publication'}; ARGV={'scanner','scanner:finalizing'}
assert(fenceFinalization()==-1 and db.lease=='scanner' and db.publication=='ticket')
print('ok modeled mid-publication error retains mixed image and blocks reconciliation/finalization')
