-- Actual ticket Lua with an in-memory Redis command boundary; no Redis server or worker is exercised.
local script = assert(loadfile('stores/redis/snapshotTicket.lua'))
local stageScript = assert(loadfile('stores/redis/snapshotStageWrite.lua'))
local cleanupScript = assert(loadfile('stores/redis/snapshotCleanupKey.lua'))
local cleanupRegistered = assert(loadfile('stores/redis/snapshotCleanupRegistered.lua'))
local cleanupStatus = assert(loadfile('stores/redis/snapshotCleanupStatus.lua'))
local reconfirmScript = assert(loadfile('stores/redis/snapshotReconfirmAbort.lua'))
local cleanupSelect = assert(loadfile('stores/redis/snapshotCleanupSelect.lua'))
local drainRegistered = dofile('stores/redis/snapshotRegisteredCleanupCoordinator.lua')
local abortAndDrain = dofile('stores/redis/snapshotAbortAndDrain.lua')
local abortAndClean = dofile('stores/redis/snapshotAbortCoordinator.lua')
local ticketKey='{api:preview}:snapshot_loader:publication_pending'
local leaseKey='{api:preview}:scanner:lease'
local loaderKey='{api:preview}:snapshot_loader:owner'
local generationKey='{api:preview}:snapshot_loader:generation'
local metricsKey='{api:preview}:metrics'
local reservationsKey='{api:preview}:snapshot_loader:used_prefixes'
KEYS = {ticketKey, leaseKey, loaderKey, generationKey, metricsKey, 'stage:{api:preview}:loader-a:__registry', reservationsKey}
local aliases = {[ticketKey]='ticket', [leaseKey]='lease', [loaderKey]='loader', [generationKey]='generation', [metricsKey]='metrics'}
local db, ttl, failHsetKey, failSremMember, failSaddKey
redis = {call = function(command, key, ...)
  key = aliases[key] or key
  local args = {...}
  if command == 'GET' then assert(type(db[key]) ~= 'table'); return db[key] or false end
  if command == 'EXISTS' then return db[key] ~= nil and 1 or 0 end
  if command == 'PTTL' then return db[key] == nil and -2 or (ttl[key] or -1) end
  if command == 'DEL' then local n=db[key] ~= nil and 1 or 0; db[key]=nil; return n end
  if command == 'SADD' then
    if key == failSaddKey then error('injected SADD failure') end
    db[key]=db[key] or {}; local n=db[key][args[1]] and 0 or 1; db[key][args[1]]=true; return n
  end
  if command == 'SISMEMBER' then return db[key] and db[key][args[1]] and 1 or 0 end
  if command == 'SCARD' then local n=0; for _ in pairs(db[key] or {}) do n=n+1 end; return n end
  if command == 'SRANDMEMBER' then
    local keys={}; for member in pairs(db[key] or {}) do table.insert(keys,member) end; table.sort(keys)
    local selected={}; for i=1, math.min(#keys,args[1]) do selected[i]=keys[i] end; return selected
  end
  if command == 'SREM' then
    if args[1] == failSremMember then error('injected SREM failure') end
    local n=db[key] and db[key][args[1]] and 1 or 0; if db[key] then db[key][args[1]]=nil; if not next(db[key]) then db[key]=nil end end; return n
  end
  if command == 'HGET' then assert(db[key] == nil or type(db[key]) == 'table'); return db[key] and db[key][args[1]] or false end
  if command == 'HSET' then
    if key == failHsetKey then error('injected HSET failure') end
    assert(db[key] == nil or type(db[key]) == 'table')
    db[key] = db[key] or {}
    for i = 1, #args, 2 do db[key][args[i]] = args[i + 1] end
    return 1
  end
  error('unexpected command: '..command)
end}
local function reset(genesis)
  db = {lease='scanner-a', loader='loader-a'}
  ttl = {lease=60000, loader=60000}
  failHsetKey=nil; failSremMember=nil; failSaddKey=nil
  if not genesis then db.generation='generation-a'; db.metrics={currentBlockHash='head-a',currentSlot='12',other='kept'} end
end
local function run(action, options)
  local o = options or {}
  local oldKeys = KEYS
  local prefix = o.stagePrefix or 'stage:{api:preview}:loader-a'
  KEYS = {ticketKey, leaseKey, loaderKey, generationKey, metricsKey, prefix .. ':__registry', reservationsKey}
  ARGV = {action, o.id or 'ticket-a', o.scanner or 'scanner-a', o.loader or 'loader-a',
    o.genesis and '0' or '1', o.genesis and '' or 'generation-a', o.genesis and '0' or '1',
    o.genesis and '' or 'head-a', o.genesis and '' or '12', prefix}
  local result = script()
  KEYS = oldKeys
  return result
end
local function stageWrite(options)
  local o = options or {}
  local oldKeys, oldArgs = KEYS, ARGV
  KEYS = {ticketKey, leaseKey, loaderKey, o.key or 'stage:{api:preview}:loader-a:metrics', 'stage:{api:preview}:loader-a:__registry', reservationsKey}
  ARGV = {o.id or 'ticket-a', o.scanner or 'scanner-a', o.loader or 'loader-a', o.field or 'currentSlot', o.value or '12'}
  local result = stageScript()
  KEYS, ARGV = oldKeys, oldArgs
  return result
end
local function cleanupKey(options)
  local o = options or {}
  local oldKeys, oldArgs = KEYS, ARGV
  local prefix = o.prefix or 'stage:{api:preview}:loader-a'
  KEYS = {ticketKey, leaseKey, o.key or (prefix .. ':metrics'), o.registry or (prefix .. ':__registry'), reservationsKey}
  ARGV = {o.id or 'ticket-a', o.scanner or 'scanner-a', o.loader or 'loader-a', prefix}
  local result = cleanupScript()
  KEYS, ARGV = oldKeys, oldArgs
  return result
end
local function cleanupBatch(keys, options)
  local o = options or {}
  local oldKeys, oldArgs = KEYS, ARGV
  local prefix = 'stage:{api:preview}:loader-a'
  KEYS = {ticketKey, leaseKey, prefix .. ':__registry', reservationsKey}
  for _, key in ipairs(keys) do table.insert(KEYS, key) end
  ARGV = {o.id or 'ticket-a', o.scanner or 'scanner-a', 'loader-a', prefix}
  local result = cleanupRegistered()
  KEYS, ARGV = oldKeys, oldArgs
  return result
end
local function registeredStatus(options)
  local o = options or {}
  local oldKeys, oldArgs = KEYS, ARGV
  local prefix = 'stage:{api:preview}:loader-a'
  KEYS = {ticketKey, leaseKey, prefix .. ':__registry', reservationsKey}
  ARGV = {o.id or 'ticket-a', o.scanner or 'scanner-a', 'loader-a', prefix}
  local result = cleanupStatus()
  KEYS, ARGV = oldKeys, oldArgs
  return result
end
local function reconfirmAbort(options)
  local o = options or {}
  local oldKeys, oldArgs = KEYS, ARGV
  local prefix = o.prefix or 'stage:{api:preview}:loader-a'
  KEYS = {ticketKey, leaseKey, o.registry or (prefix .. ':__registry'), reservationsKey}
  ARGV = {o.id or 'ticket-a', o.scanner or 'scanner-a', o.loader or 'loader-a', prefix}
  local result = reconfirmScript()
  KEYS, ARGV = oldKeys, oldArgs
  return result
end
local function selectRegistered(options)
  local o = options or {}
  local oldKeys, oldArgs = KEYS, ARGV
  local prefix = 'stage:{api:preview}:loader-a'
  KEYS = {ticketKey, leaseKey, prefix .. ':__registry', reservationsKey}
  ARGV = {o.id or 'ticket-a', o.scanner or 'scanner-a', 'loader-a', prefix}
  local result = cleanupSelect()
  KEYS, ARGV = oldKeys, oldArgs
  return result
end
local tests = 0
local function check(name, fn) fn(); tests=tests+1; print('ok '..name) end

-- Feature: a snapshot preparation persists its fenced image and blocks a second ticket.
-- Negative control: dropping the existing-ticket check admits ticket-b and fails the assertion.
check('snapshot preparation persists and excludes successors', function()
  reset(); assert(run('prepare')==1); assert(db.ticket.state=='prepared' and db.ticket.generation=='generation-a')
  assert(db.ticket.cursorHash=='head-a' and db.ticket.cursorSlot=='12' and db.metrics.other=='kept')
  assert(run('prepare', {id='ticket-b'})==-2 and db.ticket.id=='ticket-a')
end)
-- Feature: fresh genesis requires both cursor fields and generation to be absent.
-- Negative control: accepting one existing cursor field admits the incomplete genesis image.
check('genesis and partial genesis', function()
  reset(true); assert(run('prepare',{genesis=true})==1 and db.ticket.cursorPresent=='0')
  reset(true); db.metrics={currentSlot='0'}; assert(run('prepare',{genesis=true})==-3 and not db.ticket)
  reset(true); db.generation='old'; assert(run('prepare',{genesis=true})==-3 and not db.ticket)
end)
-- Feature: stale owners, generation, cursor or malformed flags cannot create a ticket.
-- Negative control: removing each corresponding comparison admits its changed fixture.
check('fences reject stale preparation', function()
  reset(); db.lease='scanner-b'; assert(run('prepare')==0 and not db.ticket)
  reset(); db.loader='loader-b'; assert(run('prepare')==0 and not db.ticket)
  reset(); ttl.lease=-1; assert(run('prepare')==0 and not db.ticket)
  reset(); ttl.loader=0; assert(run('prepare')==0 and not db.ticket)
  reset(); db.generation='generation-b'; assert(run('prepare')==-3 and not db.ticket)
  reset(); db.metrics.currentSlot='13'; assert(run('prepare')==-3 and not db.ticket)
  reset(); ARGV={'prepare','ticket-a','scanner-a','loader-a','bad','','0','','','stage:{api:preview}:loader-a'}; assert(script()==-1 and not db.ticket)
  reset(); assert(run('prepare',{stagePrefix='{api:preview}:loader-a'})==-1 and not db.ticket)
  reset(); assert(run('prepare',{stagePrefix='stage:{api:preview}:other'})==-1 and not db.ticket)
  reset(); assert(run('prepare',{stagePrefix='stage:{api:mainnet}:loader-a'})==-1 and not db.ticket)
end)
-- Feature: a retained abort closes the barrier to a delayed begin and excludes later preparation.
-- Negative control: allowing begin on an aborted ticket makes the delayed begin assertion fail.
check('abort precedes delayed begin', function()
  reset(); assert(run('prepare')==1); assert(run('abort')==1 and db.ticket.state=='aborted')
  assert(run('begin')==-2 and db.ticket.state=='aborted'); assert(run('prepare',{id='ticket-b'})==-2)
end)
-- Feature: a begin that wins the ordering leaves applying evidence which abort cannot erase.
-- Negative control: allowing abort after begin loses the applying state.
check('begin precedes abort and lost reply', function()
  reset(); assert(run('prepare')==1); assert(run('begin')==1)
  -- Model the caller losing the reply: a retry sees durable applying, not a new operation.
  assert(run('begin')==-2); assert(run('abort')==-2 and db.ticket.state=='applying')
  assert(run('prepare',{id='ticket-b'})==-2)
end)
-- Feature: a changed cursor/generation or ownership after prepare stops begin and preserves evidence.
-- Negative control: omitting the begin image or owner fence admits the altered fixture.
check('changed image and owner prevent begin', function()
  reset(); assert(run('prepare')==1); db.generation='generation-b'; assert(run('begin')==-3 and db.ticket.state=='prepared')
  reset(); assert(run('prepare')==1); db.metrics.currentBlockHash='head-b'; assert(run('begin')==-3 and db.ticket.state=='prepared')
  reset(); assert(run('prepare')==1); db.lease='scanner-b'; assert(run('begin')==0 and run('abort')==0 and db.ticket.state=='prepared')
  reset(); assert(run('prepare')==1); db.loader='loader-b'; assert(run('begin')==0 and db.ticket.state=='prepared')
  reset(); assert(run('prepare')==1); ttl.lease=0; assert(run('begin')==0 and run('abort')==0 and db.ticket.state=='prepared')
  reset(); assert(run('prepare')==1); ttl.loader=-1; assert(run('begin')==0 and db.ticket.state=='prepared')
  reset(); assert(run('prepare')==1); assert(run('abort',{id='ticket-b'})==-2 and db.ticket.state=='prepared')
end)
-- Integration invariant: cleanup runs only after the actual ticket script confirms abort;
-- an abort that wins first prevents a delayed begin. Negative control: allowing begin
-- after abort or calling cleanup before the abort result makes these assertions fail.
check('coordinator abort gates delayed begin and cleanup', function()
  reset(); assert(run('prepare')==1); db.stage='private-data'
  local result = abortAndClean(function() return run('abort') end, function()
    assert(run('begin')==-2 and db.ticket.state=='aborted')
    db.stage=nil; return 1
  end)
  assert(result=='cleanup-reported-ticket-retained' and db.stage==nil and db.ticket.state=='aborted')
  assert(run('prepare',{id='ticket-b'})==-2)
end)
-- Integration invariant: if begin won, a cleanup attempt cannot erase staging or applying evidence.
-- Negative control: ignoring the abort conflict invokes cleanup and fails both assertions.
check('coordinator holds when begin won', function()
  reset(); assert(run('prepare')==1); assert(run('begin')==1); db.stage='private-data'
  local result = abortAndClean(function() return run('abort') end, function() db.stage=nil; return 1 end)
  assert(result=='hold-abort-unconfirmed' and db.stage=='private-data' and db.ticket.state=='applying')
end)
-- Integration invariant: a lost abort response retains the aborted ticket and staging even when
-- the transition actually happened. Negative control: treating a thrown reply as success cleans it.
check('coordinator holds after lost abort reply', function()
  reset(); assert(run('prepare')==1); db.stage='private-data'
  local result = abortAndClean(function() assert(run('abort')==1); error('reply lost') end,
    function() db.stage=nil; return 1 end)
  assert(result=='hold-abort-unconfirmed' and db.stage=='private-data' and db.ticket.state=='aborted')
  assert(run('begin')==-2)
  -- A retry confirms the same aborted ticket; it does not interpret the lost reply as failure.
  result = abortAndClean(function() return run('abort') end, function() db.stage=nil; return 1 end)
  assert(result=='cleanup-reported-ticket-retained' and db.stage==nil and db.ticket.state=='aborted')
end)
-- Integration invariant: lost ownership prohibits cleanup, and an uncertain cleanup reply never
-- deletes the ticket. Negative controls: ignoring the abort fence or deleting the ticket fail.
check('coordinator preserves evidence on fence and cleanup uncertainty', function()
  reset(); assert(run('prepare')==1); db.stage='private-data'; db.lease='scanner-b'
  local result = abortAndClean(function() return run('abort') end, function() db.stage=nil; return 1 end)
  assert(result=='hold-abort-unconfirmed' and db.stage=='private-data' and db.ticket.state=='prepared')
  reset(); assert(run('prepare')==1); db.stage='private-data'
  result = abortAndClean(function() return run('abort') end, function() db.stage=nil; error('reply lost') end)
  assert(result=='hold-cleanup-unconfirmed' and db.stage==nil and db.ticket.state=='aborted')
  assert(run('prepare',{id='ticket-b'})==-2)
  -- Cleanup is idempotent in this fixture; repeating it is necessary after the lost reply.
  result = abortAndClean(function() return run('abort') end, function() db.stage=nil; return 1 end)
  assert(result=='cleanup-reported-ticket-retained' and db.ticket.state=='aborted')
  reset(); assert(run('prepare')==1); db.stage='private-data'
  result = abortAndClean(function() return run('abort') end, function() error('request outcome unknown') end)
  assert(result=='hold-cleanup-unconfirmed' and db.stage=='private-data' and db.ticket.state=='aborted')
  result = abortAndClean(function() return run('abort') end, function() db.stage=nil; return 1 end)
  assert(result=='cleanup-reported-ticket-retained' and db.stage==nil and db.ticket.state=='aborted')
end)
-- Invariant: an already-aborted ticket is reconcilable only by the same owner and prefix.
-- Negative control: removing the prefix or lease checks permits the wrong caller to clean.
check('abort reconciliation rejects mismatched identity and lease', function()
  reset(); assert(run('prepare')==1); assert(run('abort')==1); db.stage='private-data'
  local result=abortAndClean(function() return run('abort',{stagePrefix='stage:{api:preview}:other'}) end,
    function() db.stage=nil; return 1 end)
  assert(result=='hold-abort-unconfirmed' and db.stage=='private-data' and db.ticket.state=='aborted')
  db.lease='scanner-b'
  result=abortAndClean(function() return run('abort') end, function() db.stage=nil; return 1 end)
  assert(result=='hold-abort-unconfirmed' and db.stage=='private-data' and db.ticket.state=='aborted')
end)
-- Integration invariant: only the prepared ticket's private metrics hash is writable,
-- and stale ownership or a different ticket cannot change it. Negative controls: removing
-- the state, owner, or target comparisons admits the corresponding rejected write.
check('fenced stage write targets only the prepared ticket', function()
  reset(); assert(run('prepare')==1)
  local key='stage:{api:preview}:loader-a:metrics'
  assert(stageWrite()==1 and db[key].currentSlot=='12')
  assert(stageWrite({key=metricsKey, value='99'})==-3 and db.metrics.currentSlot=='12')
  assert(stageWrite({key='stage:{api:mainnet}:loader-a:metrics', value='99'})==-3 and not db['stage:{api:mainnet}:loader-a:metrics'])
  assert(stageWrite({id='ticket-b',value='99'})==-2 and db[key].currentSlot=='12')
  ttl.lease=0; assert(stageWrite({value='99'})==0 and db[key].currentSlot=='12')
  ttl.lease=60000; ttl.loader=-1; assert(stageWrite({value='99'})==0 and db[key].currentSlot=='12')
end)
-- Integration invariant: a write that arrived before abort may be cleaned up, but a delayed
-- duplicate cannot recreate the staged hash after abort. The thrown response models a lost
-- reply rather than a real network failure. Negative control: removing the state check
-- lets the delayed duplicate recreate the hash after the cleanup callback.
check('unknown stage reply and delayed write after abort', function()
  reset(); assert(run('prepare')==1)
  local key='stage:{api:preview}:loader-a:metrics'
  local ok = pcall(function() assert(stageWrite()==1); error('reply lost') end)
  assert(not ok and db[key].currentSlot=='12')
  local result=abortAndClean(function() return run('abort') end, function() db[key]=nil; return 1 end)
  assert(result=='cleanup-reported-ticket-retained' and db.ticket.state=='aborted' and db[key]==nil)
  assert(stageWrite()==-2 and db[key]==nil)
end)
-- Integration invariant: once begin wins, late staging writes cannot alter the prepared image.
-- Negative control: allowing writes in applying state overwrites the staged value.
check('applying barrier stops later stage writes', function()
  reset(); assert(run('prepare')==1); assert(stageWrite()==1); assert(run('begin')==1)
  assert(stageWrite({value='99'})==-2 and db['stage:{api:preview}:loader-a:metrics'].currentSlot=='12')
end)
-- Invariant: only the aborted ticket's exact private metrics key is removed; retry
-- after a lost reply is idempotent and the ticket is retained. Negative control:
-- removing the aborted-state or exact-key check deletes live or foreign data below.
check('bounded cleanup reconciles a modeled lost reply', function()
  reset(); assert(run('prepare')==1); assert(stageWrite()==1)
  local key='stage:{api:preview}:loader-a:metrics'
  assert(cleanupKey()==-2 and db[key].currentSlot=='12')
  assert(run('abort')==1)
  local ok=pcall(function() assert(cleanupKey()==1); error('reply lost') end)
  assert(not ok and db[key]==nil and db.ticket.state=='aborted')
  assert(cleanupKey()==2 and db[key]==nil and db.ticket.state=='aborted')
  assert(stageWrite()==-2 and db[key]==nil)
end)
-- Invariant: a current successor lease may remove the old ticket-bound key, but
-- expired/wrong owners or a successor prefix cannot be used. Negative control:
-- removing the key, ticket, or current lease check fails the corresponding assertion.
check('bounded cleanup fences takeover and isolates prefixes', function()
  reset(); assert(run('prepare')==1); assert(stageWrite()==1); assert(run('abort')==1)
  local key='stage:{api:preview}:loader-a:metrics'
  local successor='stage:{api:preview}:loader-b:metrics'; db[successor]={keep='yes'}
  db.lease='scanner-b'; ttl.lease=60000
  assert(cleanupKey()==0 and db[key].currentSlot=='12')
  assert(cleanupKey({scanner='scanner-b', key=successor})==-1 and db[successor].keep=='yes')
  assert(cleanupKey({scanner='scanner-b', id='ticket-b'})==-2 and db[key].currentSlot=='12')
  ttl.lease=-1; assert(cleanupKey({scanner='scanner-b'})==0 and db[key].currentSlot=='12')
  ttl.lease=60000; assert(cleanupKey({scanner='scanner-b'})==1 and db[key]==nil)
  assert(db[successor].keep=='yes' and db.ticket.state=='aborted')
end)
-- Invariant: registered private hashes are processed in bounded batches only after
-- abort, including by a successor lease. Removing registration or state/lease fencing
-- loses the keys or allows an unsafe cleanup and fails these assertions.
check('registered cleanup is bounded and supports lease takeover', function()
  reset(); assert(run('prepare')==1)
  local a='stage:{api:preview}:loader-a:metrics'; local b='stage:{api:preview}:loader-a:index:one'
  local registry='stage:{api:preview}:loader-a:__registry'
  assert(stageWrite()==1 and stageWrite({key=b,field='v',value='data'})==1)
  assert(db[registry][a] and db[registry][b]); assert(cleanupBatch({a})==-3 and db[a])
  assert(run('abort')==1); assert(cleanupBatch({a})==1 and not db[a] and db[b])
  db.lease='scanner-b'; ttl.lease=60000
  assert(cleanupBatch({b})==-2 and db[b]); assert(cleanupBatch({b},{scanner='scanner-b'})==1 and not db[b])
  assert(registeredStatus({scanner='scanner-b'})==0 and db[registry][registry] and db.ticket.state=='aborted'); assert(stageWrite()==0)
end)
-- Invariant: an invalid or unregistered entry in a selected batch cannot partially
-- delete valid keys. Negative controls: skip prefix, membership, or duplicate checks.
check('registered cleanup prevalidates the full selected batch', function()
  reset(); assert(run('prepare')==1); assert(stageWrite()==1); assert(run('abort')==1)
  local a='stage:{api:preview}:loader-a:metrics'; local foreign='stage:{api:preview}:loader-b:metrics'
  local registry='stage:{api:preview}:loader-a:__registry'; db[foreign]={v='keep'}
  assert(cleanupBatch({a,foreign})==-4 and db[a] and db[foreign].v=='keep' and db[registry][a])
  assert(cleanupBatch({a,a})==-4 and db[a] and db[registry][a])
  assert(cleanupBatch({a,'stage:{api:preview}:loader-a:unregistered'})==-4 and db[a])
  local tooMany={}; for i=1,65 do tooMany[i]=a end
  assert(cleanupBatch(tooMany)==-1 and db[a] and db[registry][a])
end)
-- Invariant: after a modeled lost reply, stale batch replay cannot pretend it
-- cleaned twice; retained registry evidence permits re-selection of remaining work.
-- Negative control: treating an unregistered key as an authorized delete would accept the retry.
check('registered cleanup requires reselection after unknown reply', function()
  reset(); assert(run('prepare')==1)
  local a='stage:{api:preview}:loader-a:metrics'; local b='stage:{api:preview}:loader-a:index:one'
  local registry='stage:{api:preview}:loader-a:__registry'
  assert(stageWrite()==1 and stageWrite({key=b})==1); assert(run('abort')==1)
  local ok=pcall(function() assert(cleanupBatch({a})==1); error('reply lost') end)
  assert(not ok and not db[a] and db[registry][b] and not db[registry][a])
  assert(cleanupBatch({a})==-4 and db[b]); assert(cleanupBatch({b})==1 and not db[b])
  assert(registeredStatus()==0 and db[registry][registry] and db.ticket.state=='aborted')
end)
-- Invariant: a failed staged HSET leaves its key registered so cleanup can
-- reconcile the potentially uncertain write. Negative control: register after HSET
-- and the injected failure leaves no registry evidence.
check('registration survives a staged write failure', function()
  reset(); assert(run('prepare')==1)
  local key='stage:{api:preview}:loader-a:metrics'; local registry='stage:{api:preview}:loader-a:__registry'
  failHsetKey=key; local oldKeys, oldArgs=KEYS, ARGV
  local ok=pcall(function() stageWrite() end); KEYS, ARGV=oldKeys, oldArgs
  assert(not ok and db[registry][key] and not db[key]); failHsetKey=nil
  assert(run('abort')==1); assert(cleanupBatch({key})==1 and registeredStatus()==0 and db[registry][registry] and db.ticket.state=='aborted')
end)
-- Invariant: if the second registry removal fails after both DELs, the first
-- completed key is absent from the registry and the second remains retryable.
-- Negative control: moving SREM before DEL leaves the second key present when
-- its SREM fails, while replaying the stale batch must also be refused.
check('later SREM failure preserves the interrupted key for reselection', function()
  reset(); assert(run('prepare')==1)
  local a='stage:{api:preview}:loader-a:metrics'; local b='stage:{api:preview}:loader-a:index:one'
  local registry='stage:{api:preview}:loader-a:__registry'
  assert(stageWrite()==1 and stageWrite({key=b})==1); assert(run('abort')==1)
  failSremMember=b; local oldKeys, oldArgs=KEYS, ARGV
  local ok=pcall(function() cleanupBatch({a,b}) end); KEYS, ARGV=oldKeys, oldArgs
  assert(not ok and not db[a] and not db[b] and not db[registry][a] and db[registry][b])
  assert(cleanupBatch({a,b})==-4 and db[registry][b]); failSremMember=nil
  assert(cleanupBatch({b})==1 and registeredStatus()==0 and db[registry][registry] and db.ticket.state=='aborted')
end)
-- Invariant: an empty retained registry is distinguishable from a lost registry,
-- and status is fenced by the ticket state and current lease.
-- Negative control: treating missing registry as an empty set incorrectly reports zero.
check('registry status holds on missing evidence and stale leases', function()
  reset(); assert(run('prepare')==1)
  local key='stage:{api:preview}:loader-a:metrics'; local registry='stage:{api:preview}:loader-a:__registry'
  assert(registeredStatus()==-3); assert(stageWrite()==1); assert(run('abort')==1)
  assert(registeredStatus()==1 and cleanupBatch({key})==1 and registeredStatus()==0)
  ttl.lease=0; assert(registeredStatus()==-2); ttl.lease=60000
  db[registry]=nil; assert(registeredStatus()==-4 and cleanupBatch({key})==-5)
  assert(db.ticket.state=='aborted')
end)
-- Invariant: a vanished registry cannot authorize new writes or begin publication.
-- Removing the sentinel checks admits the delayed write and begin in this scenario.
check('staging and begin hold when registry evidence is missing', function()
  reset(); assert(run('prepare')==1)
  local registry='stage:{api:preview}:loader-a:__registry'; db[registry]=nil
  assert(stageWrite()==-4 and run('begin')==-4 and db.ticket.state=='prepared')
  assert(run('abort')==1 and registeredStatus()==-4 and db.ticket.state=='aborted')
end)
-- Invariant: an existing registry prevents a new attempt from silently reusing
-- its prefix even if ticket creation previously failed after writing the sentinel.
-- Removing the existing-registry check allows the new ticket and fails the test.
check('orphan registry holds prefix after injected ticket failure', function()
  reset(); failHsetKey='ticket'; local ok=pcall(function() run('prepare') end)
  local registry='stage:{api:preview}:loader-a:__registry'
  assert(not ok and not db.ticket and db[registry][registry]); failHsetKey=nil
  assert(run('prepare')==-2 and not db.ticket and db[registry][registry])
end)
-- Invariant: one-key cleanup and batch cleanup share the same registry; a
-- lost one-key reply is reconfirmed without touching other registered data.
-- Negative control: omitting SREM leaves a stale registration, and deleting an
-- unregistered key would erase the deliberately injected foreign state.
check('one-key cleanup shares registry and holds unregistered state', function()
  reset(); assert(run('prepare')==1)
  local a='stage:{api:preview}:loader-a:metrics'; local b='stage:{api:preview}:loader-a:index:one'
  local registry='stage:{api:preview}:loader-a:__registry'
  assert(stageWrite()==1 and stageWrite({key=b})==1)
  local result=abortAndClean(function() return run('abort') end, function()
    assert(cleanupKey()==1); error('reply lost')
  end)
  assert(result=='hold-cleanup-unconfirmed' and not db[a] and not db[registry][a] and db[b] and db[registry][b])
  result=abortAndClean(function() return run('abort') end, function() return cleanupKey() end)
  assert(result=='cleanup-reported-ticket-retained' and registeredStatus()==1 and db[b])
  db[a]={foreign='preserve'}; assert(cleanupKey()==-4 and db[a].foreign=='preserve')
  db[registry]=nil; assert(cleanupKey()==-3 and db[a].foreign=='preserve' and db[b])
end)
-- Invariant: a successor can reconfirm an actual retained abort after its reply
-- was lost and clean only the selected registered key under its own lease.
-- Negative control: requiring the old lease for reconfirmation prevents takeover;
-- omitting cleanup's lease check would permit deletion after another takeover.
check('successor reconfirms lost abort and cleanup is separately fenced', function()
  reset(); assert(run('prepare')==1); assert(stageWrite()==1)
  local key='stage:{api:preview}:loader-a:metrics'
  local result=abortAndClean(function() assert(run('abort')==1); error('reply lost') end,
    function() return cleanupKey() end)
  assert(result=='hold-abort-unconfirmed' and db.ticket.state=='aborted' and db[key])
  db.lease='scanner-b'; db.loader='loader-b'; ttl.loader=-1
  result=abortAndClean(function() return reconfirmAbort({scanner='scanner-b'}) end, function()
    db.lease='scanner-c'; return cleanupKey({scanner='scanner-b'})
  end)
  assert(result=='hold-cleanup-unconfirmed' and db[key] and db.ticket.state=='aborted')
  result=abortAndClean(function() return reconfirmAbort({scanner='scanner-c'}) end,
    function() return cleanupKey({scanner='scanner-c'}) end)
  assert(result=='cleanup-reported-ticket-retained' and not db[key] and
    registeredStatus({scanner='scanner-c'})==0 and db.ticket.state=='aborted')
end)
-- Invariant: reconfirmation cannot turn a prepared or applying attempt into an
-- abort, or accept a stale lease, wrong identity, or missing registry evidence.
-- Negative control: dropping any corresponding check admits cleanup in its case.
check('successor reconfirmation holds incomplete or wrong evidence', function()
  reset(); assert(run('prepare')==1); assert(stageWrite()==1)
  local key='stage:{api:preview}:loader-a:metrics'; local registry='stage:{api:preview}:loader-a:__registry'
  db.lease='scanner-b'; assert(reconfirmAbort({scanner='scanner-b'})==-2 and db.ticket.state=='prepared' and db[key])
  db.lease='scanner-a'; assert(run('begin')==1); db.lease='scanner-b'
  assert(reconfirmAbort({scanner='scanner-b'})==-2 and db.ticket.state=='applying' and db[key])
  reset(); assert(run('prepare')==1); assert(stageWrite()==1); assert(run('abort')==1); db.lease='scanner-b'
  assert(reconfirmAbort()==0); ttl.lease=0; assert(reconfirmAbort({scanner='scanner-b'})==0); ttl.lease=60000
  assert(reconfirmAbort({scanner='scanner-b',id='ticket-b'})==-2)
  assert(reconfirmAbort({scanner='scanner-b',loader='loader-b'})==-1)
  assert(reconfirmAbort({scanner='scanner-b',registry='stage:{api:preview}:loader-b:__registry'})==-1)
  db[registry]=nil; assert(reconfirmAbort({scanner='scanner-b'})==-3 and db[key] and db.ticket.state=='aborted')
end)
-- Invariant: an aborted intact registry with more than one batch can be drained
-- by bounded re-selection, with zero returned only after all registered keys are
-- processed. Negative controls: cap below/above 64 or omit a registry member and
-- the counts, registry status, or per-key assertions fail.
check('bounded selection drains registered hashes in successive batches', function()
  reset(); assert(run('prepare')==1)
  local keys={}; for i=1,70 do
    keys[i]='stage:{api:preview}:loader-a:hash:'..i
    assert(stageWrite({key=keys[i],field='value',value='data'})==1)
  end
  assert(selectRegistered()[1]==-3); assert(run('abort')==1 and registeredStatus()==70)
  local first=selectRegistered(); assert(first[1]==1 and #first==65)
  local batch={}; for i=2,#first do table.insert(batch,first[i]) end
  assert(cleanupBatch(batch)==64 and registeredStatus()==6)
  local second=selectRegistered(); assert(second[1]==1 and #second==7)
  batch={}; for i=2,#second do table.insert(batch,second[i]) end
  assert(cleanupBatch(batch)==6 and registeredStatus()==0)
  local last=selectRegistered(); assert(last[1]==1 and #last==1)
  for _,key in ipairs(keys) do assert(not db[key]) end
  assert(db.ticket.state=='aborted' and stageWrite({key=keys[1]})==-2)
end)
-- Invariant: selection requires the retained aborted ticket, current lease and
-- intact sentinel, and refuses a selected key outside the attempt prefix.
-- Removing the relevant fence or prefix check returns an authorized selection.
check('bounded selection holds invalid lease identity and registry evidence', function()
  reset(); assert(run('prepare')==1 and stageWrite()==1 and run('abort')==1)
  local registry='stage:{api:preview}:loader-a:__registry'; local key='stage:{api:preview}:loader-a:metrics'
  assert(selectRegistered({id='ticket-b'})[1]==-3)
  db.lease='scanner-b'; assert(selectRegistered()[1]==-2); ttl.lease=0
  assert(selectRegistered({scanner='scanner-b'})[1]==-2); ttl.lease=60000
  local foreign='stage:{api:preview}:loader-b:metrics'; db[registry][foreign]=true
  assert(selectRegistered({scanner='scanner-b'})[1]==-5 and db[key] and db.ticket.state=='aborted')
  db[registry][foreign]=nil; db[registry]=nil
  assert(selectRegistered({scanner='scanner-b'})[1]==-4 and db[key] and db.ticket.state=='aborted')
end)
-- Invariant: the caller cannot claim an empty registry merely because its last
-- permitted batch succeeded. Negative control: returning complete immediately
-- after the final allowed deletion fails the two hold-budget assertions.
check('registered cleanup coordinator requires reselect after each bounded batch', function()
  reset(); assert(run('prepare')==1)
  local keys={}; for i=1,70 do
    keys[i]='stage:{api:preview}:loader-a:coordinator:'..i
    assert(stageWrite({key=keys[i]})==1)
  end
  assert(run('abort')==1)
  local function select() return selectRegistered() end
  local function clean(batch) return cleanupBatch(batch) end
  assert(drainRegistered(select,clean,1)=='hold-batch-budget' and registeredStatus()==6)
  assert(drainRegistered(select,clean,1)=='hold-batch-budget' and registeredStatus()==0)
  assert(drainRegistered(select,clean,1)=='registered-keys-empty-ticket-retained')
  assert(db.ticket.state=='aborted'); for _,key in ipairs(keys) do assert(not db[key]) end
end)
-- Invariant: an unknown selection or deletion reply and a lease loss hold rather
-- than claim completion. Retrying selects again instead of replaying stale keys.
-- Negative controls: treating thrown callbacks as success or omitting the batch
-- lease check would either return completion or delete the protected staged key.
check('registered cleanup coordinator holds unknown outcomes and lease changes', function()
  reset(); assert(run('prepare')==1 and stageWrite()==1 and run('abort')==1)
  local key='stage:{api:preview}:loader-a:metrics'; local registry='stage:{api:preview}:loader-a:__registry'
  local function clean(batch) return cleanupBatch(batch) end
  local result=drainRegistered(function() selectRegistered(); error('selection reply lost') end,clean,1)
  assert(result=='hold-selection-unconfirmed' and db[key] and db[registry][key])
  result=drainRegistered(function() local found=selectRegistered(); db.lease='scanner-b'; return found end,clean,1)
  assert(result=='hold-cleanup-unconfirmed' and db[key] and db[registry][key])
  result=drainRegistered(function() return selectRegistered({scanner='scanner-b'}) end, function(batch)
    assert(cleanupBatch(batch,{scanner='scanner-b'})==1); error('cleanup reply lost')
  end,1)
  assert(result=='hold-cleanup-unconfirmed' and not db[key] and not db[registry][key] and db.ticket.state=='aborted')
  result=drainRegistered(function() return selectRegistered({scanner='scanner-b'}) end,
    function(batch) return cleanupBatch(batch,{scanner='scanner-b'}) end,1)
  assert(result=='registered-keys-empty-ticket-retained' and db.ticket.state=='aborted')
end)
-- Invariant: malformed selection results and invalid budgets do not call cleanup.
-- Negative control: allowing a malformed status to represent an empty selection
-- or ignoring the integer budget lets one of these invocations report completion.
check('registered cleanup coordinator rejects malformed selection and budget', function()
  local cleaned=false; local function clean() cleaned=true; return 1 end
  assert(drainRegistered(function() return {0} end,clean,1)=='hold-selection-unconfirmed')
  assert(drainRegistered(function() return {1,'same','same'} end,clean,1)=='hold-selection-unconfirmed')
  assert(drainRegistered(function() return {1,''} end,clean,1)=='hold-selection-unconfirmed')
  -- Sparse or keyed callback tables must not masquerade as a dense empty RESP array.
  assert(drainRegistered(function() return {[1]=1,[3]='hidden'} end,clean,1)=='hold-selection-unconfirmed')
  assert(drainRegistered(function() return {[1]=1,extra='hidden'} end,clean,1)=='hold-selection-unconfirmed')
  assert(drainRegistered(function() return {1} end,clean,0)=='hold-invalid-budget')
  assert(drainRegistered(function() return {1} end,clean,1.5)=='hold-invalid-budget')
  assert(not cleaned)
end)
-- Invariant: every attempt reserves its exact prefix before writing its
-- registry or ticket, and a retained reservation prevents reuse even if the
-- registry or ticket is missing. Negative control: removing the reservation
-- membership check permits both injected-failure prefixes to be reused.
check('durable reservation holds prefixes after partial preparation', function()
  local prefix='stage:{api:preview}:loader-a'; local registry=prefix..':__registry'
  reset(); failSaddKey=registry; local ok=pcall(function() run('prepare') end)
  assert(not ok and not db.ticket and not db[registry] and db[reservationsKey][prefix]); failSaddKey=nil
  assert(run('prepare')==-4 and not db.ticket and not db[registry])
  reset(); failHsetKey='ticket'; ok=pcall(function() run('prepare') end); failHsetKey=nil
  assert(not ok and not db.ticket and db[registry][registry] and db[reservationsKey][prefix])
  db[registry]=nil; assert(run('prepare')==-4 and not db.ticket and not db[registry])
  db.loader='loader-b'; local other='stage:{api:preview}:loader-b'
  assert(run('prepare',{loader='loader-b',stagePrefix=other,id='ticket-b'})==1)
  assert(db[reservationsKey][prefix] and db[reservationsKey][other] and db.ticket.id=='ticket-b')
end)
-- Invariant: an expiring reservation set cannot authorize a new attempt, since
-- expiry could allow a previously reserved prefix to be reused. Removing the TTL
-- check admits the attempt and mutates its ticket and registry.
check('expiring reservation set cannot authorize preparation', function()
  reset(); db[reservationsKey]={['stage:{api:preview}:loader-b']=true}; ttl[reservationsKey]=5000
  assert(run('prepare')==-4 and not db.ticket and not db['stage:{api:preview}:loader-a:__registry'])
  assert(db[reservationsKey]['stage:{api:preview}:loader-b'])
end)
-- Invariant: all supported transitions hold if the active attempt loses its
-- durable prefix reservation or if that set becomes expiring. Removing any
-- reservation check allows the corresponding write, begin, abort, or cleanup.
check('active attempt holds when reservation evidence disappears or expires', function()
  local prefix='stage:{api:preview}:loader-a'; local key=prefix..':metrics'; local registry=prefix..':__registry'
  for _,failure in ipairs({'set missing','member missing','set expiring'}) do
    local function damage()
      if failure=='set missing' then db[reservationsKey]=nil
      elseif failure=='member missing' then db[reservationsKey][prefix]=nil
      else ttl[reservationsKey]=5000 end
    end
    reset(); assert(run('prepare')==1 and stageWrite()==1); damage()
    assert(stageWrite({value='99'})==-5 and run('begin')==-5 and run('abort')==-5)
    assert(db[key].currentSlot=='12' and db.ticket.state=='prepared' and db[registry][key])
    reset(); assert(run('prepare')==1 and stageWrite()==1 and run('abort')==1); damage()
    assert(reconfirmAbort()==-4 and registeredStatus()==-5 and selectRegistered()[1]==-6)
    assert(cleanupKey()==-5 and cleanupBatch({key})==-6)
    assert(db[key].currentSlot=='12' and db[registry][key] and db.ticket.state=='aborted')
  end
end)
-- Invariant: lost abort and cleanup replies plus lease takeovers never erase
-- the retained ticket or let stale cleanup act; a successor reselects registered
-- work. Removing either callback outcome check or batch lease fence fails this flow.
check('abort through successor registered drain retains evidence across unknown replies', function()
  reset(); assert(run('prepare')==1)
  local prefix='stage:{api:preview}:loader-a'; local a=prefix..':metrics'; local b=prefix..':index:one'
  local unregistered=prefix..':unregistered'; local other='stage:{api:preview}:loader-b:metrics'
  assert(stageWrite()==1 and stageWrite({key=b})==1)
  db[unregistered]={keep='unregistered'}; db[other]={keep='other-attempt'}
  local result=abortAndDrain(function() assert(run('abort')==1); error('lost abort reply') end,
    function() error('drain must not run') end)
  assert(result=='hold-abort-unconfirmed' and db.ticket.state=='aborted' and db[a] and db[b])
  db.lease='scanner-b'; db.loader='loader-b'; ttl.loader=-1
  result=abortAndDrain(function() return reconfirmAbort({scanner='scanner-b'}) end, function()
    return drainRegistered(function()
      local selected=selectRegistered({scanner='scanner-b'}); db.lease='scanner-c'; return selected
    end, function(keys) return cleanupBatch(keys,{scanner='scanner-b'}) end,2)
  end)
  assert(result=='hold-drain-unconfirmed' and db[a] and db[b] and db.ticket.state=='aborted')
  result=abortAndDrain(function() return reconfirmAbort({scanner='scanner-c'}) end, function()
    return drainRegistered(function() return selectRegistered({scanner='scanner-c'}) end, function(keys)
      assert(cleanupBatch(keys,{scanner='scanner-c'})==2); error('lost cleanup reply')
    end,2)
  end)
  assert(result=='hold-drain-unconfirmed' and not db[a] and not db[b] and db.ticket.state=='aborted')
  db.lease='scanner-d'
  result=abortAndDrain(function() return reconfirmAbort({scanner='scanner-d'}) end, function()
    return drainRegistered(function() return selectRegistered({scanner='scanner-d'}) end,
      function(keys) return cleanupBatch(keys,{scanner='scanner-d'}) end,2)
  end)
  assert(result=='registered-keys-empty-ticket-retained' and registeredStatus({scanner='scanner-d'})==0)
  assert(db.ticket.state=='aborted' and db[reservationsKey][prefix] and db.metrics.currentBlockHash=='head-a')
  assert(db[unregistered].keep=='unregistered' and db[other].keep=='other-attempt')
end)
print(tests..' tests passed')
