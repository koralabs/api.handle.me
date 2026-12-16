-- Offline synthetic command-shape checks, using the actual batch script and fake Redis.
local replay=dofile('stores/redis/snapshotStageBatch.fake-replay.lua')
local db,prefix=replay({
  {cmd='HSET',key=':hash',args={'field','value'}},
  {cmd='SADD',key=':set',args={'keep','remove'}},
  {cmd='SREM',key=':set',args={'remove'}},
  {cmd='ZADD',key=':sorted',args={'10','keep','20','remove'}},
  {cmd='ZREM',key=':sorted',args={'remove'}},
  {cmd='ZREMRANGEBYSCORE',key=':empty-score',args={'0','10'}},
  {cmd='ZREMRANGEBYRANK',key=':empty-rank',args={'0','-1'}}
})
assert(db[prefix..':hash'].field=='value')
assert(db[prefix..':set'].keep and not db[prefix..':set'].remove)
assert(db[prefix..':sorted'].keep==10 and not db[prefix..':sorted'].remove)
print('mixed command shapes preserve selected fake state')
