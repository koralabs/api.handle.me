import { randomUUID } from 'node:crypto';
import { isSet, isUint8Array } from 'node:util/types';
import { IndexNames, LogCategory, Logger } from '@koralabs/kora-labs-common';
import { RedisHandlesStore } from './index';
import { getApiCacheKey, getApiHandleBurnsKey, getApiMetricsKey, getApiMptRebuildPendingKey, getApiMptRootHashKey, getApiRegistryLabelsKey, getApiScannedBlocksKey, getApiScannerLeaseKey, getApiScannerPublicationKey, getApiSnapshotGenerationKey } from './keys';
import { ProjectionStore } from './projectionStore';
import { buildAndStoreMptRootHash } from '../../utils/snapshotVerification';

// The original image and the undo before-image are captured atomically with the
// shadow copy. A binary DUMP stays inside Valkey and never crosses the JS bridge.
const TOUCH = `
local function image(key) return redis.call('DUMP', key) or '' end
local function logical(key)
  local kind = redis.call('TYPE', key).ok
  local value = {}
  if kind == 'set' then value = redis.call('SMEMBERS', key); table.sort(value)
  elseif kind == 'hash' then
    local fields = redis.call('HKEYS', key); table.sort(fields)
    for _, field in ipairs(fields) do table.insert(value, field); table.insert(value, redis.call('HGET', key, field)) end
  elseif kind == 'zset' then value = redis.call('ZRANGE', key, 0, -1, 'WITHSCORES')
  elseif kind == 'string' then value = redis.call('GET', key)
  elseif kind ~= 'none' then return redis.error_reply('Unsupported projection key type') end
  return cmsgpack.pack({kind, value})
end
local live, draft, observed, undo = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
if redis.call('HEXISTS', observed, live) == 0 then
  if redis.call('PTTL', live) >= 0 then return redis.error_reply('Expiring projection key') end
  local original = image(live)
  local value = logical(live)
  if type(value) == 'table' and value.err then return value end
  redis.call('HSET', observed, live, value)
  if original ~= '' then redis.call('RESTORE', draft, 0, original) end
end
if ARGV[1] == '1' then redis.call('HSETNX', undo, live, image(draft)) end
return 1
`;

// A durable ticket must exist before publication can be sent. The lease, cursor,
// and snapshot checks prevent an obsolete stage from reserving the next block.
const PREPARE = `
local p = cjson.decode(ARGV[1])
-- Scanner lease lost; snapshot changed; cursor changed; Publication already pending.
if redis.call('GET', KEYS[1]) ~= p.owner or redis.call('PTTL', KEYS[1]) <= 0 then return -1 end
if redis.call('EXISTS', KEYS[3]) ~= 0 or (redis.call('GET', KEYS[4]) or '') ~= p.ticket.snapshotGeneration then return -2 end
if redis.call('TYPE', KEYS[2]).ok ~= 'hash' or redis.call('HGET', KEYS[2], 'currentBlockHash') ~= p.ticket.start.hash or tonumber(redis.call('HGET', KEYS[2], 'currentSlot') or '') ~= p.ticket.start.slot then return -3 end
if redis.call('EXISTS', KEYS[5]) ~= 0 then return -4 end
redis.call('SET', KEYS[5], ARGV[2])
return 1
`;

// All validation precedes the first public mutation: Redis/Valkey scripts do not roll back runtime errors.
const PUBLISH = `
local function logical(key)
  local kind = redis.call('TYPE', key).ok
  local value = {}
  if kind == 'set' then value = redis.call('SMEMBERS', key); table.sort(value)
  elseif kind == 'hash' then
    local fields = redis.call('HKEYS', key); table.sort(fields)
    for _, field in ipairs(fields) do table.insert(value, field); table.insert(value, redis.call('HGET', key, field)) end
  elseif kind == 'zset' then value = redis.call('ZRANGE', key, 0, -1, 'WITHSCORES')
  elseif kind == 'string' then value = redis.call('GET', key)
  elseif kind ~= 'none' then return redis.error_reply('Unsupported projection key type') end
  return cmsgpack.pack({kind, value})
end
local p = cjson.decode(ARGV[1])
local function fail(message) return redis.error_reply(message) end
-- Scanner lease lost, ticket changed, snapshot active, snapshot generation changed, cursor changed.
if redis.call('GET', KEYS[1]) ~= p.owner or redis.call('PTTL', KEYS[1]) <= 0 then return -1 end
if redis.call('GET', KEYS[10]) ~= p.ticket then return -2 end
if redis.call('EXISTS', KEYS[3]) ~= 0 then return -3 end
if (redis.call('GET', KEYS[4]) or '') ~= p.snapshotGeneration then return -4 end
if redis.call('TYPE', KEYS[2]).ok ~= 'hash' or redis.call('HGET', KEYS[2], 'currentBlockHash') ~= p.start.hash or tonumber(redis.call('HGET', KEYS[2], 'currentSlot')) ~= p.start.slot then return -5 end
local ledgerType = redis.call('TYPE', KEYS[5]).ok
if ledgerType ~= 'none' and ledgerType ~= 'zset' then return fail('Invalid scanner ledger') end
if redis.call('ZSCORE', KEYS[5], p.block.hash) then return fail('Block already in scanner ledger') end
if redis.call('EXISTS', KEYS[8]) ~= 0 then return fail('Block undo already exists') end
local undoType = redis.call('TYPE', KEYS[7]).ok
if undoType ~= 'none' and undoType ~= 'hash' then return fail('Invalid staged undo') end
for _, key in ipairs(p.reads) do
  local value = logical(key)
  if type(value) == 'table' and value.err then return value end
  if redis.call('HGET', KEYS[6], key) ~= value then return -6 end
end
local root = redis.call('GET', p.rootDraft)
if not root or string.len(root) ~= 64 or not string.match(root, '^[0-9a-f]+$') then return fail('Invalid projected root') end
for _, key in ipairs(p.writes) do
  local draft = p.prefix .. ':key:' .. key
  local value = logical(draft)
  if type(value) == 'table' and value.err then return value end
  if redis.call('HGET', KEYS[7], key) == false then return fail('Missing undo before-image') end
end
-- Only private staging is modified until all public-write preconditions have passed.
redis.call('HSET', KEYS[7], 'header', ARGV[2])
for _, key in ipairs(p.writes) do
  local draft = p.prefix .. ':key:' .. key
  redis.call('HSET', KEYS[7], 'after:' .. key, logical(draft))
end
for _, key in ipairs(p.writes) do
  local draft = p.prefix .. ':key:' .. key
  if redis.call('EXISTS', draft) == 1 then redis.call('RENAME', draft, key) else redis.call('DEL', key) end
end
redis.call('RENAME', KEYS[7], KEYS[8])
if p.clearPending then redis.call('DEL', KEYS[9]) end
redis.call('ZADD', KEYS[5], p.block.slot, p.block.hash)
redis.call('HSET', KEYS[2], 'currentSlot', p.block.slot, 'currentBlockHash', p.block.hash, 'lastSlot', p.tip.slot, 'tipBlockHash', p.tip.hash)
return 1
`;

const PREPARE_CONFLICTS = new Map([[-1, 'lease lost'], [-2, 'snapshot changed'], [-3, 'cursor changed'], [-4, 'publication already pending']]);
const PUBLISH_CONFLICTS = new Map([[-1, 'lease lost'], [-2, 'publication ticket changed'], [-3, 'snapshot active'], [-4, 'snapshot generation changed'], [-5, 'cursor changed'], [-6, 'projection input changed']]);

class BlockPublicationConflict extends Error {
    constructor(phase: string, reason: string) { super(`${phase}: ${reason}`); }
}

interface Point { hash: string; slot: number }
interface BlockPoint extends Point { previousHash: string }
export interface BlockPublicationTicket {
    id: string;
    start: Point;
    block: BlockPoint;
    snapshotGeneration: string;
}
const validPoint = (point: Point) => !!point && typeof point.hash === 'string' && /^[a-f0-9]{64}$/.test(point.hash) && Number.isSafeInteger(point.slot) && point.slot > 0;

// A positive result proves that this particular publication reached its final
// cursor write. Absence is never proof of failure: the original EVAL may still run.
const RECONCILE = `
local p = cjson.decode(ARGV[1])
if redis.call('EXISTS', KEYS[5]) ~= 0 or (redis.call('GET', KEYS[1]) or '') ~= p.snapshotGeneration then return 0 end
if redis.call('HGET', KEYS[2], 'currentBlockHash') ~= p.block.hash or tonumber(redis.call('HGET', KEYS[2], 'currentSlot') or '') ~= p.block.slot then return 0 end
if tonumber(redis.call('ZSCORE', KEYS[3], p.block.hash) or '') ~= p.block.slot then return 0 end
local header = redis.call('HGET', KEYS[4], 'header')
if not header then return 0 end
local ok, h = pcall(cjson.decode, header)
if not ok or type(h) ~= 'table' or h.version ~= 1 or h.publicationId ~= p.id or h.snapshotGeneration ~= p.snapshotGeneration or
  type(h.parent) ~= 'table' or h.parent.hash ~= p.start.hash or h.parent.slot ~= p.start.slot or
  type(h.block) ~= 'table' or h.block.hash ~= p.block.hash or h.block.slot ~= p.block.slot or h.block.previousHash ~= p.start.hash then return 0 end
if ARGV[2] ~= '' then
  if redis.call('GET', KEYS[6]) ~= ARGV[2] or redis.call('PTTL', KEYS[6]) <= 0 or redis.call('GET', KEYS[7]) ~= ARGV[1] then return 0 end
  local observedType = redis.call('TYPE', KEYS[8]).ok
  if observedType ~= 'hash' or type(h.reads) ~= 'table' or #h.reads == 0 or redis.call('HLEN', KEYS[8]) ~= #h.reads then return 0 end
  local seen = {}
  for _, key in ipairs(h.reads) do
    if type(key) ~= 'string' or seen[key] or redis.call('HEXISTS', KEYS[8], key) ~= 1 then return 0 end
    seen[key] = true
  end
  -- The ticket is the durable reference to these private keys. Clean them in
  -- the same script as acknowledgement so a later invocation can finish cleanup.
  for _, key in ipairs(h.reads) do redis.call('DEL', ARGV[3] .. ':key:' .. key) end
  redis.call('DEL', KEYS[8], KEYS[9], KEYS[7])
end
return 1
`;

function assertPublicationTicket(ticket: BlockPublicationTicket): void {
    if (!ticket || !/^[a-f0-9-]{36}$/.test(ticket.id) || !validPoint(ticket.start) || !validPoint(ticket.block) ||
        ticket.block.previousHash !== ticket.start.hash || ticket.block.slot <= ticket.start.slot || typeof ticket.snapshotGeneration !== 'string') {
        throw new Error('Invalid publication ticket');
    }
}

export function readPendingBlockPublication(live: RedisHandlesStore): BlockPublicationTicket | null {
    const value = live.redisClientCall('get', getApiScannerPublicationKey());
    if (value === null) return null;
    if (value === undefined) throw new Error('Publication ticket read was not confirmed');
    const ticket: BlockPublicationTicket = JSON.parse(String(value));
    assertPublicationTicket(ticket);
    return ticket;
}

function checkPublication(live: RedisHandlesStore, ticket: BlockPublicationTicket, owner: string): 'published' | 'unknown' {
    assertPublicationTicket(ticket);
    const prefix = `draft:${getApiCacheKey(ticket.id)}`;
    const keys = [getApiSnapshotGenerationKey(), getApiMetricsKey(), getApiScannedBlocksKey(), getApiCacheKey(`scanner:undo:${ticket.block.hash}`), getApiCacheKey('snapshot_loader:owner'), getApiScannerLeaseKey(), getApiScannerPublicationKey(), `${prefix}:observed`, `${prefix}:undo`];
    const result = live.redisClientCall('customCommand', ['EVAL', RECONCILE, String(keys.length), ...keys, JSON.stringify(ticket), owner, prefix]);
    if (result === 1) return 'published';
    if (result === 0) return 'unknown';
    throw new Error('Publication reconciliation was not confirmed');
}

// Atomically stop this lease token from preparing or publishing any more blocks
// before legacy scan finalization can touch the live root or metrics. A delayed
// PREPARE carrying the old token cannot pass after the token changes.
const FENCE_FINALIZATION = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
local ttl = redis.call('PTTL', KEYS[1])
if ttl <= 0 then return 0 end
if redis.call('EXISTS', KEYS[2]) ~= 0 then return -1 end
redis.call('PSETEX', KEYS[1], ttl, ARGV[2])
return 1
`;

export function fenceBlockPublicationFinalization(live: RedisHandlesStore, owner: string, closingOwner: string): 'fenced' | 'lease-lost' | 'pending' {
    if (!owner || owner.endsWith(':finalizing') || closingOwner !== `${owner}:finalizing`) throw new Error('Invalid scanner finalization owner');
    const result = live.redisClientCall('customCommand', ['EVAL', FENCE_FINALIZATION, '2', getApiScannerLeaseKey(), getApiScannerPublicationKey(), owner, closingOwner]);
    if (result === 1) return 'fenced';
    if (result === 0) return 'lease-lost';
    if (result === -1) return 'pending';
    throw new Error('Scanner finalization fence was not confirmed');
}

export function reconcileBlockPublication(live: RedisHandlesStore, ticket: BlockPublicationTicket): 'published' | 'unknown' {
    return checkPublication(live, ticket, '');
}

// Acknowledgement removes the private draft and exact ticket under the current
// scanner lease, after the same atomic evidence check. Unknown outcomes hold.
export function acknowledgeBlockPublication(live: RedisHandlesStore, ticket: BlockPublicationTicket, owner: string): 'published' | 'unknown' {
    if (!owner) throw new Error('Invalid scanner owner');
    return checkPublication(live, ticket, owner);
}

const READS = new Set(['get', 'hget', 'hgetall', 'scard', 'smembers', 'zrange', 'zrangeWithScores', 'zmscore']);
const WRITES = new Set(['set', 'del', 'hset', 'hdel', 'sadd', 'srem', 'zadd', 'zrem', 'zremRangeByScore', 'zremRangeByRank']);
const validDraftReply = (command: string, value: unknown): boolean => {
    if (command === 'get' || command === 'hget') return value === null || typeof value === 'string' || isUint8Array(value);
    if (command === 'set') return value === 'OK';
    if (command === 'smembers') return isSet(value);
    if (['hgetall', 'zrange', 'zrangeWithScores', 'zmscore'].includes(command)) return Array.isArray(value);
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
};

/** Private per-block projection; not yet wired into ordinary scanner execution. */
export class BlockProjection extends ProjectionStore {
    private readonly publicationId = randomUUID();
    private readonly prefix = `draft:${getApiCacheKey(this.publicationId)}`;
    private readonly observedKey = `${this.prefix}:observed`;
    private readonly undoKey = `${this.prefix}:undo`;
    private readonly observed = new Set<string>();
    private readonly cleanupKeys = new Set<string>();
    private readonly written = new Set<string>();
    private readonly roots = Object.values(IndexNames).map(index => getApiCacheKey(index));
    private readonly snapshotGeneration: string;
    private readonly owner: string;
    private readonly start: Point;
    private published = false;
    private discarded = false;
    private cleanupConfirmed = false;
    private mutationUncertain = false;
    private publicationAttempted = false;
    private rootComputed = false;
    private computingRoot = false;
    private writingRoot = false;
    private clearPending = false;

    constructor(private readonly live: RedisHandlesStore, owner: string, start: Point) {
        super();
        if (!owner || owner.endsWith(':finalizing') || !validPoint(start)) throw new Error('Invalid projection owner or starting cursor');
        this.owner = owner;
        this.start = { hash: start.hash, slot: start.slot };
        const generation = live.redisClientCall('get', getApiSnapshotGenerationKey());
        if (generation === undefined) throw new Error('Snapshot generation read was not confirmed');
        this.snapshotGeneration = generation === null ? '' : String(generation);
    }

    private assertKey(key: string) {
        const allowed = this.roots.some(root => key === root || key.startsWith(`${root}:`)) ||
            [getApiHandleBurnsKey(), getApiMptRootHashKey(), getApiMptRebuildPendingKey(), getApiRegistryLabelsKey()].includes(key);
        if (!allowed) throw new Error(`Unsupported projection key: ${key}`);
    }

    private draft(key: string) { return `${this.prefix}:key:${key}`; }

    protected dispatch(command: string, ...args: any[]): any {
        if (this.discarded) throw new Error('Projection was discarded');
        if (this.publicationAttempted) throw new Error('Projection publication was already attempted');
        if (!READS.has(command) && !WRITES.has(command)) throw new Error(`Unsupported projection command: ${command}`);
        const keys: string[] = command === 'del' ? args[0] : [args[0]];
        if (!Array.isArray(keys) || !keys.length || keys.some(key => typeof key !== 'string')) throw new Error('Invalid projection keys');
        const write = WRITES.has(command);
        keys.forEach(key => this.assertKey(key));
        if (write && keys.includes(getApiMptRebuildPendingKey())) throw new Error('Projection pending flag is managed by root computation');
        if (write && this.computingRoot && !this.writingRoot) throw new Error('Cannot mutate projection while computing its root');
        if (write) this.rootComputed = false;
        for (const key of keys) {
            if (!this.observed.has(key) || (write && !this.written.has(key))) {
                this.cleanupKeys.add(key);
                let result: unknown;
                try {
                    result = this.live.redisClientCall('customCommand', ['EVAL', TOUCH, '4', key, this.draft(key), this.observedKey, this.undoKey, write ? '1' : '0']);
                } catch (error) {
                    this.mutationUncertain = true;
                    this.discarded = true;
                    throw error;
                }
                if (result !== 1) {
                    this.mutationUncertain = true;
                    this.discarded = true;
                    throw new Error('Projection staging was not confirmed');
                }
                this.observed.add(key);
                if (write) this.written.add(key);
            }
        }
        const mapped = command === 'del' ? [keys.map(key => this.draft(key)), ...args.slice(1)] : [this.draft(keys[0]), ...args.slice(1)];
        let result: unknown;
        try {
            result = this.live.redisClientCall(command, ...mapped);
        } catch (error) {
            this.discarded = true;
            if (write) this.mutationUncertain = true;
            throw error;
        }
        if (!validDraftReply(command, result)) {
            this.discarded = true;
            if (write) this.mutationUncertain = true;
            throw new Error(`Projection ${command} reply was not confirmed`);
        }
        return result;
    }

    public async computeRoot(): Promise<string> {
        if (this.discarded || this.computingRoot || this.publicationAttempted) throw new Error('Projection root computation is unavailable');
        this.rootComputed = false;
        this.computingRoot = true;
        try {
            this.clearPending = this.redisClientCall('get', getApiMptRebuildPendingKey()) != null;
            const root = await buildAndStoreMptRootHash(this, hash => {
                this.writingRoot = true;
                try { this.setMptRootHash(hash); } finally { this.writingRoot = false; }
            });
            if (this.discarded) throw new Error('Projection was discarded during root computation');
            this.rootComputed = true;
            return root;
        } finally {
            this.computingRoot = false;
        }
    }

    public publicationTicket(block: BlockPoint): BlockPublicationTicket {
        if (this.discarded) throw new Error('Projection was discarded');
        if (!validPoint(block) || block.previousHash !== this.start.hash || block.slot <= this.start.slot) throw new Error('Invalid publication block');
        return { id: this.publicationId, start: { ...this.start }, block: { ...block }, snapshotGeneration: this.snapshotGeneration };
    }

    public publish(block: BlockPoint, tip: Point): void {
        const { owner, start } = this;
        if (this.discarded || this.publicationAttempted || !validPoint(block) || !validPoint(tip) || block.previousHash !== start.hash || block.slot <= start.slot || tip.slot < block.slot) throw new Error('Invalid or discontinuous block publication');
        const root = getApiMptRootHashKey();
        if (!this.rootComputed || !this.observed.has(root)) throw new Error('Projected root was not computed');
        const journal = getApiCacheKey(`scanner:undo:${block.hash}`);
        const ticket = this.publicationTicket(block);
        const encodedTicket = JSON.stringify(ticket);
        const payload = { owner, start, block, tip, ticket: encodedTicket, snapshotGeneration: this.snapshotGeneration, prefix: this.prefix, rootDraft: this.draft(root), clearPending: this.clearPending, reads: [...this.observed], writes: [...this.written] };
        const header = JSON.stringify({ version: 1, publicationId: this.publicationId, block, parent: start, snapshotGeneration: this.snapshotGeneration, keys: [...this.written], reads: [...this.observed] });
        const prepareKeys = [getApiScannerLeaseKey(), getApiMetricsKey(), getApiCacheKey('snapshot_loader:owner'), getApiSnapshotGenerationKey(), getApiScannerPublicationKey()];
        const keys = [getApiScannerLeaseKey(), getApiMetricsKey(), getApiCacheKey('snapshot_loader:owner'), getApiSnapshotGenerationKey(), getApiScannedBlocksKey(), this.observedKey, this.undoKey, journal, getApiMptRebuildPendingKey(), getApiScannerPublicationKey()];
        // A transport failure can occur after the script committed. Never replay or
        // destroy its private inputs until a separate reconciliation proves the outcome.
        this.publicationAttempted = true;
        try {
            const prepared = this.live.redisClientCall('customCommand', ['EVAL', PREPARE, String(prepareKeys.length), ...prepareKeys, JSON.stringify({ owner, ticket }), encodedTicket]);
            const prepareConflict = PREPARE_CONFLICTS.get(prepared);
            if (prepareConflict) throw new BlockPublicationConflict('prepare', prepareConflict);
            if (prepared !== 1) throw new Error('Publication ticket was not confirmed');
            const result = this.live.redisClientCall('customCommand', ['EVAL', PUBLISH, String(keys.length), ...keys, JSON.stringify(payload), header]);
            const publishConflict = PUBLISH_CONFLICTS.get(result);
            if (publishConflict) throw new BlockPublicationConflict('publish', publishConflict);
            if (result !== 1) throw new Error('Unexpected publication response');
            this.published = true;
        } catch (cause) {
            if (cause instanceof BlockPublicationConflict) Logger.log({ message: `Scanner block publication refused (${cause.message}); reconciliation required.`, category: LogCategory.WARN, event: 'scannerProjection.publicationConflict' });
            throw new Error('Block publication outcome is unknown; reconciliation required', { cause });
        }
    }

    public get hasUnresolvedPublication(): boolean {
        return this.publicationAttempted && !this.published;
    }

    /** Only this projection's unguessable private keys are removed. */
    public discard(): void {
        if (this.publicationAttempted && !this.published) throw new Error('Cannot discard an unresolved block publication');
        if (this.cleanupConfirmed) return;
        this.discarded = true;
        const result = this.live.redisClientCall('del', [this.observedKey, this.undoKey, ...[...this.cleanupKeys].map(key => this.draft(key))]);
        if (!Number.isSafeInteger(result) || result < 0 || this.mutationUncertain) throw new Error('Projection cleanup was not confirmed');
        this.cleanupConfirmed = true;
    }
}
