import '../tests/network-guard.cjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { publishSnapshot } from './redisSync.worker.js';

const live = '{api:preview}', stage = `stage:${live}:loader-a`;
const fence = { key: `${live}:snapshot_loader:owner`, owner: 'loader-a', scannerKey: `${live}:scanner:lease`, scannerOwner: 'scanner-a' };
const pending = `${live}:snapshot_loader:publication_pending`;
const imagePending = `${live}:scanner:image_publication`;
const blockPending = `${live}:scanner:publication_pending`;
const args = { liveTag: live, stageTag: stage, liveRoots: [`${live}:metrics`, `${live}:utxo`],
    originalMetrics: { currentBlockHash: 'old', currentSlot: '1' }, originalProgress: {} };
const quote = value => JSON.stringify(String(value));
const table = object => `{${Object.entries(object).map(([k, v]) => `[${quote(k)}]=${typeof v === 'object' ? table(v) : quote(v)}`).join(',')}}`;

// Runs the real worker's EVAL source through Lua against a deliberately narrow in-memory Redis boundary.
function evalPublish(db, command) {
    const count = Number(command[2]);
    const keys = command.slice(3, 3 + count), values = command.slice(3 + count);
    const source = `local db=${table(db)}\nKEYS={${keys.map(quote).join(',')}}\nARGV={${values.map(quote).join(',')}}\n` +
        `local expected=${table({ originalMetrics: args.originalMetrics, originalProgress: args.originalProgress })}\n` +
        `cjson={decode=function() return expected end}\nredis={call=function(cmd,key,...) local a={...}; local v=db[key]\n` +
        `if cmd=='GET' then return v or false elseif cmd=='HGET' then return v and v[a[1]] or false ` +
        `elseif cmd=='HLEN' then local n=0; for _ in pairs(v or {}) do n=n+1 end; return n ` +
        `elseif cmd=='EXISTS' then return v and 1 or 0 elseif cmd=='DEL' then db[key]=nil; return v and 1 or 0 ` +
        `elseif cmd=='RENAME' then assert(v); db[a[1]]=v; db[key]=nil; return 'OK' ` +
        `elseif cmd=='SET' then db[key]=a[1]; return 'OK' end; error(cmd) end}\n` +
        `local f=assert(load(${quote(command[1])})); local r=f(); ` +
        `print(r,db[${quote(`${live}:metrics`)}].currentBlockHash,db[${quote(`${stage}:metrics`)}] and 'present' or 'missing',db[${quote(pending)}] and 'present' or 'missing',db[${quote(`${live}:snapshot_loader:generation`)}] or 'none')\n`;
    const result = spawnSync('lua', ['-'], { input: source, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const [status, hash, stageStatus, pendingStatus, generation] = result.stdout.trim().split('\t');
    db[`${live}:metrics`] = { currentBlockHash: hash, currentSlot: status === '1' ? '2' : '1' };
    if (stageStatus === 'missing') delete db[`${stage}:metrics`];
    assert.equal(pendingStatus, db[pending] ? 'present' : 'missing');
    if (generation !== 'none') db[`${live}:snapshot_loader:generation`] = generation;
    return Number(status);
}

function fakeClient({ removeTicketFence = false } = {}) {
    const db = { [fence.key]: fence.owner, [fence.scannerKey]: fence.scannerOwner,
        [`${live}:metrics`]: { currentBlockHash: 'old', currentSlot: '1' },
        [`${stage}:metrics`]: { currentBlockHash: 'new', currentSlot: '2' } };
    let failAfterEval = false, evals = 0;
    return { db, setLostReply() { failAfterEval = true; }, get evals() { return evals; },
        async watch() {}, async unwatch() {}, async get(key) { return db[key] ?? null; },
        async exec(batch) {
            const command = batch.commands[2].argsArray.args.map(value => Buffer.from(value).toString());
            if (command[0] === 'SCAN') {
                const prefix = command[3].slice(0, -1);
                return [1, 1, ['0', Object.keys(db).filter(key => key.startsWith(prefix))]];
            }
            assert.equal(command[0], 'EVAL'); evals++;
            if (removeTicketFence) {
                const fenceLine = "if redis.call('EXISTS', KEYS[6]) ~= 0 or redis.call('EXISTS', KEYS[7]) ~= 0 then return -2 end";
                assert.ok(command[1].includes(fenceLine));
                command[1] = command[1].replace(fenceLine, '');
            }
            const result = evalPublish(db, command);
            if (failAfterEval) { failAfterEval = false; throw new Error('modeled lost reply'); }
            return [1, 1, result];
        }
    };
}

// Invariant: a pending snapshot or image ticket prevents legacy publication without destroying evidence.
// Removing either ticket check lets its test change the live metrics and fail these assertions.
for (const ticket of [pending, imagePending]) {
    test(`actual legacy publisher holds for pending ${ticket}`, async () => {
        const client = fakeClient(); client.db[ticket] = { id: 'other-ticket' };
        assert.equal(await publishSnapshot(client, fence, args), -2);
        assert.equal(client.db[`${live}:metrics`].currentBlockHash, 'old');
        assert.equal(client.db[`${stage}:metrics`].currentBlockHash, 'new');
        assert.deepEqual(client.db[ticket], { id: 'other-ticket' });
        assert.equal(client.db[`${live}:snapshot_loader:generation`], undefined);
        assert.equal(client.evals, 1);
        const control = fakeClient({ removeTicketFence: true }); control.db[ticket] = { id: 'other-ticket' };
        assert.equal(await publishSnapshot(control, fence, args), 1);
        assert.equal(control.db[`${live}:metrics`].currentBlockHash, 'new');
    });
}

// Unsafe characterization, not the target contract: the separate candidate block ticket is not checked by this publisher.
// Adding the block-ticket fence would prevent the observed fake image swap and fail this assertion.
test('characterizes legacy publication while a candidate block ticket exists', async () => {
    const client = fakeClient();
    client.db[blockPending] = { id: 'prior-block' };
    assert.equal(await publishSnapshot(client, fence, args), 1);
    assert.equal(client.db[`${live}:metrics`].currentBlockHash, 'new');
    assert.equal(client.db[`${stage}:metrics`], undefined);
    assert.deepEqual(client.db[blockPending], { id: 'prior-block' });
});

// Characterization: missing stage metrics takes precedence over the pending-ticket Lua check.
// Removing the early return reaches EVAL and returns -2, failing these exact observations.
test('missing stage metrics returns before the pending ticket is checked by Lua', async () => {
    const client = fakeClient();
    client.db[pending] = { id: 'other-ticket' };
    delete client.db[`${stage}:metrics`];
    assert.equal(await publishSnapshot(client, fence, args), -1);
    assert.equal(client.evals, 0);
    assert.deepEqual(client.db[pending], { id: 'other-ticket' });
    assert.deepEqual(client.db[`${live}:metrics`], { currentBlockHash: 'old', currentSlot: '1' });
    assert.equal(client.db[`${live}:snapshot_loader:generation`], undefined);
});

// A lost success reply without a ticket remains unresolved; this fence is not recovery.
test('lost successful legacy publication reply still cannot be reconciled by retry', async () => {
    const client = fakeClient(); client.setLostReply();
    await assert.rejects(publishSnapshot(client, fence, args), /modeled lost reply/);
    assert.equal(client.db[`${live}:metrics`].currentBlockHash, 'new');
    assert.equal(client.db[`${stage}:metrics`], undefined);
    assert.equal(client.db[`${live}:snapshot_loader:generation`], 'loader-a');
    assert.equal(await publishSnapshot(client, fence, args), -1);
    assert.equal(client.evals, 1);
});

// Invariant: the worker does not execute the publish script when its checked owner is stale.
// Removing the ownership check makes this test observe an EVAL and publication instead of rejection.
test('actual worker rejects a stale owner before legacy publication', async () => {
    const client = fakeClient(); client.db[fence.key] = 'other-loader';
    await assert.rejects(publishSnapshot(client, fence, args), /ownership fence lost/);
    assert.equal(client.evals, 0);
    assert.equal(client.db[`${live}:metrics`].currentBlockHash, 'old');
});
