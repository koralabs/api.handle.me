import { Logger, REDIS_HOST } from '@koralabs/kora-labs-common';
import { Batch, GlideClient } from '@valkey/valkey-glide';
import { parentPort } from 'node:worker_threads';

let glideClient;
let snapshotClient;
const snapshotTTL = 60_000;
const hashImage = raw => Object.fromEntries((Array.isArray(raw) ? raw : Object.entries(raw ?? {}).map(([field, value]) => ({ field, value })))
    .map(entry => [String(entry.field ?? entry.key), String(entry.value)]).sort(([a], [b]) => a.localeCompare(b)));
const sameHash = (raw, expected) => JSON.stringify(hashImage(raw)) === JSON.stringify(hashImage(expected));

// This client is private to snapshot transactions: unrelated worker requests must not
// share WATCH state. The synchronous store sends only one snapshot request at a time.
async function getSnapshotClient() {
    if (!snapshotClient) snapshotClient = await GlideClient.createClient({
        addresses: [{ host: REDIS_HOST, port: getRedisPort() }],
        useTLS: process.env.REDIS_USE_TLS ? process.env.REDIS_USE_TLS === 'true' : true,
        requestTimeout: 20_000
    });
    return snapshotClient;
}

export async function claimSnapshot(client, args) {
    const { fence, scannerOriginal = fence.scannerOwner, metricsKey, progressKey, originalMetrics, originalProgress, requireEmpty, pattern, dataRoots } = args;
    await client.watch([fence.key, fence.scannerKey, metricsKey, progressKey]);
    try {
        if (await client.get(fence.key) !== null || (await client.get(fence.scannerKey) ?? null) !== scannerOriginal ||
            !sameHash(await client.hgetall(metricsKey), originalMetrics) || !sameHash(await client.hgetall(progressKey), originalProgress)) return false;
        if (requireEmpty) {
            let cursor = '0';
            do {
                const result = await client.scan(cursor, { match: pattern, count: 1000 });
                cursor = String(result[0]);
                if (result[1].some(key => dataRoots.some(root => String(key) === root || String(key).startsWith(`${root}:`)))) return false;
            } while (cursor !== '0');
        }
        const batch = new Batch(true);
        batch.set(fence.key, fence.owner, { conditionalSet: 'onlyIfDoesNotExist', expiry: { type: 'PX', count: snapshotTTL } });
        if (fence.ownsScannerLease) batch.set(fence.scannerKey, fence.scannerOwner, { conditionalSet: 'onlyIfDoesNotExist', expiry: { type: 'PX', count: snapshotTTL } });
        const result = await client.exec(batch, true);
        return result !== null && result[0] === 'OK';
    } finally {
        await client.unwatch();
    }
}

// Valkey does not roll back a script after a runtime error, so every rename source is checked before any live key changes.
// KEYS: loader owner, scanner lease, live metrics, live progress, then staged/live RENAME pairs, then obsolete live keys.
const PUBLISH_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] or redis.call('GET', KEYS[2]) ~= ARGV[2] then return 0 end
local expected = cjson.decode(ARGV[4])
local function matches(key, fields)
  local n = 0
  for field, value in pairs(fields) do
    if redis.call('HGET', key, field) ~= value then return false end
    n = n + 1
  end
  return redis.call('HLEN', key) == n
end
if not matches(KEYS[3], expected.originalMetrics) or not matches(KEYS[4], expected.originalProgress) then return -1 end
local last = 4 + 2 * tonumber(ARGV[3])
for i = 5, last, 2 do
  if redis.call('EXISTS', KEYS[i]) ~= 1 then return -1 end
end
for i = last + 1, #KEYS do redis.call('DEL', KEYS[i]) end
for i = 5, last, 2 do redis.call('RENAME', KEYS[i], KEYS[i + 1]) end
redis.call('DEL', KEYS[4])
return 1
`;

async function publishSnapshot(client, fence, args) {
    const { liveTag, stageTag, liveRoots, originalMetrics, originalProgress } = args;
    const roots = new Set(liveRoots.map(key => key.slice(liveTag.length + 1)));
    const enumerate = async tag => {
        const found = new Set(); // SCAN may repeat keys; never rename a source twice.
        let cursor = '0';
        do {
            const [next, page] = await fencedSnapshotCall(client, fence, 'scan', [cursor, { match: `${tag}:*`, count: 1000 }]);
            cursor = String(next);
            for (const key of page) {
                const suffix = String(key).slice(tag.length + 1);
                if (roots.has(suffix.split(':', 1)[0])) found.add(suffix);
            }
        } while (cursor !== '0');
        return found;
    };
    const staged = await enumerate(stageTag);
    if (!staged.has('metrics')) return -1;
    const obsolete = await enumerate(liveTag);
    const keys = [fence.key, fence.scannerKey, `${liveTag}:metrics`, `${liveTag}:snapshot_loader:progress`];
    for (const suffix of staged) {
        obsolete.delete(suffix);
        keys.push(`${stageTag}:${suffix}`, `${liveTag}:${suffix}`);
    }
    for (const suffix of obsolete) keys.push(`${liveTag}:${suffix}`);
    const expected = { originalMetrics: hashImage(originalMetrics), originalProgress: hashImage(originalProgress) };
    return fencedSnapshotCall(client, fence, 'customCommand', [[
        'EVAL', PUBLISH_SCRIPT, String(keys.length), ...keys, fence.owner, fence.scannerOwner, String(staged.size), JSON.stringify(expected)
    ]]);
}

export async function fencedSnapshotCall(client, fence, cmd, args) {
    await client.watch([fence.key, fence.scannerKey]);
    try {
        if (await client.get(fence.key) !== fence.owner || (await client.get(fence.scannerKey) ?? null) !== fence.scannerOwner) {
            throw new Error('Snapshot ownership fence lost');
        }
        const batch = new Batch(true);
        batch.pexpire(fence.key, snapshotTTL);
        batch.pexpire(fence.scannerKey, snapshotTTL);
        if (cmd === 'batch') {
            for (const [method, values] of args[0]) batch[method](...values);
        } else if (cmd === 'scan') {
            // Glide Batch has no scan method; keep SCAN in the watched transaction.
            const [cursor, { match, count }] = args;
            batch.customCommand(['SCAN', cursor, 'MATCH', match, 'COUNT', String(count)]);
        } else batch[cmd](...args);
        const result = await client.exec(batch, true);
        if (result === null) throw new Error('Snapshot ownership fence changed');
        return cmd === 'batch' ? result.slice(2) : result[2];
    } finally {
        await client.unwatch();
    }
} 
export const getRedisPort = () => {
    const parsedPort = Number(process.env.REDIS_PORT);
    if (Number.isInteger(parsedPort) && parsedPort > 0) return parsedPort;
    return 6379;
};

async function getClient() {
    if (!glideClient) {
        //Logger.local('REDIS_HOST_WORKER', process.env.REDIS_HOST_US_EAST_1, process.env.AWS_REGION, `REDIS_HOST_${process.env.AWS_REGION}`.toUpperCase().replace(/-/g, '_'))
        glideClient = await GlideClient.createClient({
            addresses: [{ host: REDIS_HOST, port: getRedisPort() }],
            useTLS: process.env.REDIS_USE_TLS ? process.env.REDIS_USE_TLS == 'true' : true,
            requestTimeout: 20_000,
            advancedConfiguration: {
                connectionTimeout: 10_000
            }
        });
        const status = await glideClient.ping();
        if (status == 'PONG') {
            Logger.local('Connected to Valkey');
        }
    }
    return glideClient;
}

if (parentPort) {
    parentPort.on('message', async (m) => {
        const { id, sab, payload, reply } = m;
        const view = new Int32Array(sab);
        try {
            //logKeyRequest('handle:', payload); // What is getting passed in?
            const client = await getClient();
            if (payload.cmd === 'snapshotClaim') {
                const result = await claimSnapshot(await getSnapshotClient(), payload.args[0]);
                reply.postMessage({ id, ok: true, result });
                return;
            }
            if (payload.cmd === 'snapshotPublish') {
                const result = await publishSnapshot(await getSnapshotClient(), payload.fence, payload.args[0]);
                reply.postMessage({ id, ok: true, result });
                return;
            }
            if (payload.cmd === 'snapshotDropStage') {
                // Unfenced on purpose: the prefix embeds this loader's private owner token, so no successor shares it.
                let cursor = '0';
                do {
                    const [next, page] = await client.scan(cursor, { match: `${payload.args[0]}:*`, count: 1000 });
                    cursor = String(next);
                    if (page.length) await client.del(page);
                } while (cursor !== '0');
                reply.postMessage({ id, ok: true, result: 1 });
                return;
            }
            if (payload.cmd === 'snapshotRelease') {
                const fence = payload.args[0];
                const result = await client.customCommand(['EVAL', "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end", '1', fence.key, fence.owner]);
                if (fence.ownsScannerLease) await client.customCommand(['EVAL', "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end", '1', fence.scannerKey, fence.scannerOwner]);
                reply.postMessage({ id, ok: true, result });
                return;
            }
            if (payload.fence) {
                const result = await fencedSnapshotCall(await getSnapshotClient(), payload.fence, payload.cmd, payload.args);
                reply.postMessage({ id, ok: true, result });
                return;
            }
            switch (payload.cmd) {
                case 'close': {
                    await client.close();
                    glideClient = undefined;
                    const result = 'closed';
                    await reply.postMessage({ id, ok: true, result });
                    break;
                }
                case 'batch': {
                    //Logger.local('BATCH');
                    const pipeline = new Batch(true);
                    for (const [cmd, args] of payload.args[0]) {
                        //Logger.local(cmd, args);
                        pipeline[cmd](...args);
                    }
                    const result = await client.exec(pipeline, true, { timeout: 20_000 });
                    reply.postMessage({ id, ok: true, result });
                    break;
                }
                default: {
                    //Logger.local('VALKEY', payload.cmd, payload.args);
                    const result = await client[payload.cmd](...payload.args);
                    reply.postMessage({ id, ok: true, result });
                    break;
                }
            }
            //logKeyResult('handle:', payload, result) // What is the result from Valkey?
        } catch (e) {
            if (e?.constructor?.name === 'ClosingError' || e?.message?.includes('Connection error')) {
                glideClient = undefined;
            }
            const message = `ERROR WITH PAYLOAD: ${JSON.stringify(payload)} | ERROR: ${JSON.stringify(e)} | STACK: ${e?.stack}`;
            reply.postMessage({ id, ok: false, error: { message, stack: e?.stack } });
        } finally {
            reply.close();
            Atomics.store(view, 0, 1);
            Atomics.notify(view, 0, 1);
        }
    });
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- debug helper, enabled by uncommenting its call above
function logKeyRequest(key, payload) {
    if (payload.args && payload.args.length > 0 && typeof payload.args[0] == 'string' && payload.args[0].startsWith(key)) {
        Logger.local({ message: `Valkey request for ${payload.args[0]}: ${JSON.stringify(payload)}` });
    }
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- debug helper, enabled by uncommenting its call above
function logKeyResult(key, payload, result) {
    if (payload.args && payload.args.length > 0 && typeof payload.args[0] == 'string' && payload.args[0].startsWith(key)) {
        Logger.local({ message: `Valkey result for ${payload.args[0]}: ${JSON.stringify(result)}` });
    }
}
