import '../tests/network-guard.cjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { claimSnapshot } from './redisSync.worker.js';

const tag = '{api:preview}';
const snapshotTicket = `${tag}:snapshot_loader:publication_pending`;
const imageTicket = `${tag}:scanner:image_publication`;
const blockTicket = `${tag}:scanner:publication_pending`;
const fence = { key: `${tag}:snapshot_loader:owner`, owner: 'loader-a', scannerKey: `${tag}:scanner:lease`, scannerOwner: 'scanner-a', ownsScannerLease: false };
const args = { fence, metricsKey: `${tag}:metrics`, progressKey: `${tag}:snapshot_loader:progress`,
    originalMetrics: { currentBlockHash: 'old', currentSlot: '1' }, originalProgress: {}, requireEmpty: false, pattern: `${tag}:*`, dataRoots: [] };
function fakeClient({ pending, race } = {}) {
    const db = new Map([[fence.scannerKey, fence.scannerOwner], [args.metricsKey, args.originalMetrics]]);
    if (pending) db.set(pending, { id: 'prior' });
    let watched = [], execCount = 0, unwatched = false;
    return { db, get watched() { return watched; }, get execCount() { return execCount; }, get unwatched() { return unwatched; },
        async watch(keys) { watched = [...keys]; }, async unwatch() { unwatched = true; },
        async get(key) { return db.get(key) ?? null; },
        async exists(keys) { return keys.filter(key => db.has(key)).length; },
        async hgetall(key) { return db.get(key) ?? {}; },
        async exec(batch) {
            execCount++;
            assert.equal(batch.isAtomic, true);
            if (race) {
                db.set(race, { id: 'raced' });
                if (watched.includes(race)) return null;
                db.set(fence.key, fence.owner);
                return ['OK'];
            }
            db.set(fence.key, fence.owner);
            return ['OK'];
        }
    };
}

// Feature: an extant snapshot or image ticket blocks the actual worker's claim before ownership is written.
// Negative control: removing the ticket-existence check makes the corresponding assertion fail.
for (const pending of [snapshotTicket, imageTicket]) {
    test(`claim refuses an existing ${pending}`, async () => {
        const client = fakeClient({ pending });
        assert.equal(await claimSnapshot(client, args), false);
        assert.equal(client.db.has(fence.key), false);
        assert.deepEqual(client.db.get(pending), { id: 'prior' });
        assert.equal(client.execCount, 0);
        assert.equal(client.unwatched, true);
    });
}

// Feature: a ticket created after the read invalidates the modeled watched transaction.
// Negative control: omitting the ticket from WATCH makes the fake EXEC succeed and fail this assertion.
for (const race of [snapshotTicket, imageTicket]) {
    test(`modeled ${race} creation race cannot claim ownership`, async () => {
        const client = fakeClient({ race });
        assert.equal(await claimSnapshot(client, args), false);
        assert.ok(client.watched.includes(snapshotTicket));
        assert.ok(client.watched.includes(imageTicket));
        assert.equal(client.db.has(fence.key), false);
        assert.equal(client.db.get(race).id, 'raced');
        assert.equal(client.unwatched, true);
    });
}

// Unsafe characterization, not the target contract: the candidate block ticket is not in the worker's WATCH/check set.
// Checking this ticket would make both success assertions fail; the modeled race is not real Redis concurrency.
for (const mode of ['present', 'race']) {
    test(`characterizes snapshot claim with ${mode} candidate block ticket`, async () => {
        const client = fakeClient(mode === 'present' ? { pending: blockTicket } : { race: blockTicket });
        assert.equal(await claimSnapshot(client, args), true);
        assert.equal(client.db.get(fence.key), fence.owner);
        assert.equal(client.db.get(blockTicket).id, mode === 'present' ? 'prior' : 'raced');
        assert.equal(client.watched.includes(blockTicket), false);
        assert.equal(client.unwatched, true);
    });
}

// Feature: a ticket prepared by the actual offline Lua candidate has the key the actual worker claim refuses.
// Failure caught: changing either side's ticket key permits a modeled successor to claim.
// The prepared record is copied between two fake boundaries, not a durable Redis handoff.
test('a candidate-prepared snapshot ticket blocks the actual worker claim', async () => {
    const source = `
local tag='{api:preview}'
local ticket=tag..':snapshot_loader:publication_pending'
local prefix='stage:'..tag..':loader-a'
KEYS={ticket,tag..':scanner:lease',tag..':snapshot_loader:owner',tag..':snapshot_loader:generation',tag..':metrics',prefix..':__registry',tag..':snapshot_loader:used_prefixes'}
ARGV={'prepare','ticket-a','scanner-a','loader-a','1','gen-a','1','old','1',prefix}
local db={[KEYS[2]]='scanner-a',[KEYS[3]]='loader-a',[KEYS[4]]='gen-a',[KEYS[5]]={currentBlockHash='old',currentSlot='1'}}
redis={call=function(cmd,key,...)
 local a={...}; local v=db[key]
 if cmd=='GET' then return v or false elseif cmd=='EXISTS' then return v and 1 or 0
 elseif cmd=='PTTL' then if not v then return -2 end; return (key==KEYS[2] or key==KEYS[3]) and 60000 or -1
 elseif cmd=='HGET' then return v and v[a[1]] or false
 elseif cmd=='SISMEMBER' then return v and v[a[1]] and 1 or 0
 elseif cmd=='SADD' then db[key]=v or {}; db[key][a[1]]=true; return 1
 elseif cmd=='HSET' then db[key]=v or {}; for i=1,#a,2 do db[key][a[i]]=a[i+1] end; return 1 end
 error(cmd)
end}
local result=assert(loadfile('stores/redis/snapshotTicket.lua'))()
assert(result==1)
print(ticket,db[ticket].id,db[ticket].state)
`;
    const result = spawnSync('lua', ['-'], { input: source, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const [preparedKey, id, state] = result.stdout.trim().split('\t');
    assert.equal(preparedKey, snapshotTicket);
    assert.equal(id, 'ticket-a');
    assert.equal(state, 'prepared');
    const successor = fakeClient(); successor.db.set(preparedKey, { id, state });
    successor.db.set(fence.scannerKey, 'scanner-b');
    const successorArgs = { ...args, fence: { ...fence, owner: 'loader-b', scannerOwner: 'scanner-b' } };
    assert.equal(await claimSnapshot(successor, successorArgs), false);
    assert.equal(successor.db.has(fence.key), false);
    assert.deepEqual(successor.db.get(preparedKey), { id, state });
});

test('without pending tickets an unchanged original can claim ownership', async () => {
    const client = fakeClient();
    assert.equal(await claimSnapshot(client, args), true);
    assert.equal(client.db.get(fence.key), fence.owner);
    assert.equal(client.unwatched, true);
});
