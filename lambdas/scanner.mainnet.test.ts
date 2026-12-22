// The real Mainnet scanner and chain REST helper; only the network (UTxO RPC client, REST, Koios) and the store are faked.
import { LockedLambdaReason } from '@koralabs/kora-labs-common';

const hex = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));
const hashOf = (byte: string) => byte.repeat(64);
const POLICY = 'f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a';
const OWNER = '000de140616c696365';
const coin = (value: bigint) => ({ bigInt: { case: 'int', value } });
const DEMETER = 'cardano-mainnet.blockfrost-m1.dmtr.host';
const HOSTED = 'cardano-mainnet.blockfrost.io';

jest.mock('@utxorpc/sdk', () => ({
    CardanoSyncClient: class { readTip = async () => ({ slot: 160n, hash: '4'.repeat(64) }); },
    CardanoWatchClient: class {
        inner = { watchTx: () => (async function* () { yield* (globalThis as any).streamEvents; })() };
    }
}));
jest.mock('../stores/redis');
jest.mock('../repositories/handlesRepository');

// Block 50 moves a Handle to an output that names its datum only by hash; block 51 closes it.
const streamEvents = () => [
    { action: { case: 'apply', value: {
        chain: { case: 'cardano', value: { successful: true, hash: hex(hashOf('1')), inputs: [], mint: [], outputs: [{ address: hex(`61${'11'.repeat(28)}`), coin: coin(2_000_000n), datum: { hash: hex(hashOf('d')) }, assets: [{ policyId: hex(POLICY), assets: [{ name: hex(OWNER), quantity: { case: 'mintCoin', value: coin(1n) } }] }] }] } },
        block: { chain: { case: 'cardano', value: { header: { hash: hex(hashOf('a')), height: 50n, slot: 100n } } } } } } },
    { action: { case: 'idle', value: { slot: 160n, height: 51n, hash: hex(hashOf('4')) } } }
];

const originalEnv = process.env;
const originalFetch = global.fetch;
afterEach(() => { process.env = originalEnv; global.fetch = originalFetch; jest.restoreAllMocks(); });

type Rest = (path: string) => Response | undefined;
const setup = (env: Record<string, string | undefined> = {}) => {
    process.env = { ...originalEnv, NETWORK: 'mainnet', SCANNER_CHAIN_SOURCE: 'demeter', DEMETER_UTXORPC_ENDPOINT: 'stream.example', DEMETER_UTXORPC_API_KEY: 'stream-key', DEMETER_BLOCKFROST_API_KEY: 'rest-key', BLOCKFROST_API_KEY: 'hosted-key', ...env };
    (globalThis as any).streamEvents = streamEvents();
    const calls: { host: string; path: string; headers: Record<string, string>; at: number }[] = [];
    const net = { rest: ((_path: string) => undefined) as Rest, koiosTip: true };
    global.fetch = jest.fn(async (input: any, init?: RequestInit) => {
        const url = new URL(String(input));
        const path = url.pathname.replace('/api/v1/', '/').replace('/api/v0/', '/');
        calls.push({ host: url.hostname, path, headers: (init?.headers ?? {}) as Record<string, string>, at: Date.now() });
        if (url.hostname === 'api.koios.rest') {
            if (path === '/tip') return net.koiosTip ? Response.json([{ abs_slot: 160, block_height: 51, hash: hashOf('4') }]) : new Response('{}', { status: 500 });
            if (path === '/datum_info') return Response.json([{ datum_hash: hashOf('d'), bytes: 'd87980' }]);
            return Response.json([]);
        }
        const replaced = net.rest(path);
        if (replaced) return replaced;
        if (path === '/blocks/latest') return Response.json({ slot: 160, height: 51, hash: hashOf('4') });
        if (path.endsWith('/next')) return Response.json([]);
        return Response.json({ slot: 90, height: 40, hash: hashOf('9') });
    }) as typeof fetch;

    const metrics = { currentSlot: 90, currentBlockHash: hashOf('9'), utxoSchemaVersion: 1, indexSchemaVersion: 1, lockLambdas: LockedLambdaReason.UNLOCKED } as Record<string, any>;
    const stored: any[] = [];
    const store = {
        initialize: jest.fn(), pipeline: jest.fn((commands: () => void) => { commands(); return []; }), redisClientCall: jest.fn(),
        getIndexSchemaVersion: () => 1, getUTxOSchemaVersion: () => 1, recordScannedBlock: jest.fn(), trimScannedBlocksToRecent: jest.fn(),
        getKeysFromIndex: () => [], getMptRootHash: () => undefined, setMptRootHash: jest.fn(), getValuesFromOrderedSet: () => []
    };
    const repo = {
        getMetrics: () => ({ ...metrics }), setMetrics: (next: object) => Object.assign(metrics, next), getUTxO: jest.fn(),
        addMintDataFromUTxOs: () => new Map(), addUTxOsWithMintDataAndUpdateIndexes: (utxos: any[]) => stored.push(...utxos), removeUTxOs: jest.fn(), getHandle: jest.fn(), removeHandle: jest.fn()
    };
    const logs: { event?: string; category?: string }[] = [];
    let scanner: any;
    jest.isolateModules(() => {
        const redis = require('../stores/redis');
        const repository = require('../repositories/handlesRepository');
        redis.RedisHandlesStore.mockImplementation(() => store);
        redis.getHandlesStore.mockImplementation(() => store);
        repository.HandlesRepository.mockImplementation(() => repo);
        jest.spyOn(require('@koralabs/kora-labs-common').Logger, 'log').mockImplementation((entry: any) => { logs.push(entry); });
        scanner = require('./scanner.app');
    });
    const hosts = () => [...new Set(calls.map((c) => c.host))].sort();
    return { scan: () => scanner.Internal.scan(), calls, hosts, net, metrics, stored, events: () => logs.map((l) => l.event) };
};

describe('Mainnet scanner with SCANNER_CHAIN_SOURCE=demeter', () => {
    it('reads chain REST from Demeter only, at most two a second, and resolves a streamed datum hash', async () => {
        const { scan, calls, hosts, metrics, stored } = setup();
        await scan();
        await scan();
        expect(hosts()).toEqual(['api.koios.rest', DEMETER]);
        const rest = calls.filter((c) => c.host === DEMETER);
        expect(rest.every((c) => c.headers['dmtr-api-key'] === 'rest-key' && c.headers.project_id === undefined)).toBe(true);
        expect(rest.length).toBeGreaterThan(1);
        rest.slice(1).forEach((c, i) => expect(c.at - rest[i].at).toBeGreaterThanOrEqual(490));
        expect(stored[0].datum).toBe('d87980');
        expect([metrics.currentSlot, metrics.currentBlockHash]).toEqual([100, hashOf('a')]);
    }, 20_000);

    it.each([
        ['the tip cannot be read', { currentSlot: 90 }, (path: string) => (path === '/blocks/latest' ? new Response('{}', { status: 500 }) : undefined), 'scannerLambda.chainTipUnavailable', false],
        ['a deep-gap cursor cannot be confirmed', { currentSlot: -4_000 }, (path: string) => (path === `/blocks/${hashOf('9')}` ? new Response('{}', { status: 500 }) : undefined), 'scannerLambda.cursorUnconfirmed', true]
    ])('holds at the cursor when %s', async (_name, start, rest, event, koiosTip) => {
        const { scan, calls, net, metrics, stored, events } = setup();
        Object.assign(metrics, start);
        Object.assign(net, { rest, koiosTip });
        await expect(scan()).resolves.toBe(false);
        expect(events()).toContain(event);
        expect(metrics.currentBlockHash).toBe(hashOf('9'));
        expect(stored).toEqual([]);
        expect(calls.some((c) => c.path.endsWith('/next'))).toBe(false);
    });

    it('sends nothing to hosted or Demeter when the Demeter key is missing', async () => {
        const { scan, hosts } = setup({ DEMETER_BLOCKFROST_API_KEY: '' });
        await expect(scan()).rejects.toThrow('DEMETER_BLOCKFROST_API_KEY is required');
        expect(hosts()).toEqual([]);
    });
});

describe('Mainnet scanner without the setting', () => {
    it('keeps reading hosted Blockfrost with its own key', async () => {
        const { scan, calls, hosts } = setup({ SCANNER_CHAIN_SOURCE: undefined });
        await scan();
        expect(hosts()).toContain(HOSTED);
        expect(hosts()).not.toContain(DEMETER);
        expect(calls.filter((c) => c.host === HOSTED).every((c) => c.headers.project_id === 'hosted-key')).toBe(true);
    });
});
