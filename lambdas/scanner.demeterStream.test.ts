// The real scanner over the block stream; only the network is faked (UTxO RPC client, Koios, chain REST) and the store.
import { LockedLambdaReason } from '@koralabs/kora-labs-common';

const hex = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));
const hashOf = (byte: string) => byte.repeat(64);
const POLICY = 'f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a';
const OWNER = '000de140616c696365';
const coin = (value: bigint) => ({ bigInt: { case: 'int', value } });
const header = (byte: string, height: number, slot: number) => ({ header: { hash: hex(hashOf(byte)), height: BigInt(height), slot: BigInt(slot) } });
const TIP = { slot: 160n, hash: hashOf('4') };

// Block 50 is ordinary. Block 51 holds two transactions whose native reference scripts only Koios has as bytes.
const streamedTx = (byte: string, native: boolean) => ({
    successful: true, hash: hex(hashOf(byte)), inputs: [{ txHash: hex(hashOf('9')), outputIndex: 0 }], mint: [],
    outputs: [{ address: hex(`60${'11'.repeat(28)}`), coin: coin(2_000_000n), assets: [{ policyId: hex(POLICY), assets: [{ name: hex(OWNER), quantity: { case: 'mintCoin', value: coin(1n) } }] }], ...(native ? { script: { script: { case: 'native', value: {} } } } : {}) }]
});
const applied = (byte: string, native: boolean, blockByte: string, height: number, slot: number) => ({
    action: { case: 'apply', value: { chain: { case: 'cardano', value: streamedTx(byte, native) }, block: { chain: { case: 'cardano', value: header(blockByte, height, slot) } } } }
});

jest.mock('@utxorpc/sdk', () => ({
    CardanoSyncClient: class { readTip = async () => ({ slot: 160n, hash: '4'.repeat(64) }); },
    CardanoWatchClient: class {
        inner = {
            watchTx: (request: { intersect: { slot: bigint }[] }) => (async function* () {
                const events = (globalThis as any).streamEvents as { slot: number; event: unknown }[];
                for (const item of events) if (item.slot > Number(request.intersect[0].slot)) yield item.event;
            })()
        };
    }
}));
jest.mock('../stores/redis');
jest.mock('../repositories/handlesRepository');

const script = { type: 'timelock', bytes: `8200581c${'11'.repeat(28)}` };
const koiosRecord = (byte: string) => ({
    tx_hash: hashOf(byte), block_hash: hashOf('b'), block_height: 51, absolute_slot: 140, inputs: [{ tx_hash: 'seed', tx_index: 0 }], reference_inputs: [], assets_minted: [], metadata: {},
    outputs: [{ tx_hash: hashOf(byte), tx_index: 0, value: '2000000', datum_hash: null, stake_addr: null, payment_addr: { bech32: 'addr_test1holder', cred: '' }, asset_list: [{ policy_id: POLICY, asset_name: OWNER, quantity: '1' }], inline_datum: null, reference_script: script }]
});

const originalEnv = process.env;
const originalFetch = global.fetch;

const setup = () => {
    process.env = { ...originalEnv, SCANNER_CHAIN_SOURCE: 'demeter', DEMETER_UTXORPC_ENDPOINT: 'stream.example', DEMETER_UTXORPC_API_KEY: 'stream-key', DEMETER_BLOCKFROST_API_KEY: 'rest-key' };
    (globalThis as any).streamEvents = [
        { slot: 100, event: applied('1', false, 'a', 50, 100) },
        { slot: 140, event: applied('2', true, 'b', 51, 140) },
        { slot: 140, event: applied('3', true, 'b', 51, 140) },
        { slot: 160, event: { action: { case: 'idle', value: { slot: TIP.slot, height: 52n, hash: hex(TIP.hash) } } } }
    ];
    const koios = { reads: [] as string[], answer: (_hash: string): Response => Response.json([]) };
    const network = (process.env.NETWORK ?? 'preview').toLowerCase();
    const txInfo = `https://${network === 'mainnet' ? 'api' : network}.koios.rest/api/v1/tx_info`;
    global.fetch = jest.fn(async (input: any, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.href === txInfo) {
            const [txHash] = JSON.parse(String(init?.body))._tx_hashes;
            koios.reads.push(txHash);
            return koios.answer(txHash);
        }
        if (url.hostname.includes('blockfrost')) return Response.json({ slot: 160, height: 52, hash: TIP.hash });
        throw new Error(`Unexpected test network request: ${url}`);
    }) as typeof fetch;

    const kv = new Map<string, string>();
    const metrics = { currentSlot: 90, currentBlockHash: hashOf('9'), utxoSchemaVersion: 1, indexSchemaVersion: 1, lockLambdas: LockedLambdaReason.UNLOCKED } as Record<string, any>;
    const stored: any[] = [];
    const store = {
        initialize: jest.fn(), pipeline: jest.fn((commands: () => void) => { commands(); return []; }),
        redisClientCall: jest.fn((cmd: string, args: any) => {
            if (cmd !== 'customCommand') return undefined;
            const [verb, key] = args as string[];
            if (verb !== 'INCR') return 1;
            kv.set(key, `${Number(kv.get(key) ?? 0) + 1}`);
            return Number(kv.get(key));
        }),
        getIndexSchemaVersion: () => 1, getUTxOSchemaVersion: () => 1, recordScannedBlock: jest.fn(), trimScannedBlocksToRecent: jest.fn(),
        getKeysFromIndex: () => [], getMptRootHash: () => undefined, setMptRootHash: jest.fn(), getValuesFromOrderedSet: () => [],
        listScannedBlocksFrom: () => [], removeScannedBlocks: jest.fn(), clearBlockUndo: jest.fn()
    };
    const repo = {
        getMetrics: () => ({ ...metrics }), setMetrics: (next: object) => Object.assign(metrics, next),
        addMintDataFromUTxOs: () => new Map(), addUTxOsWithMintDataAndUpdateIndexes: (utxos: any[]) => stored.push(...utxos), removeUTxOs: jest.fn(), getHandle: jest.fn(), removeHandle: jest.fn(), recordBlockUndo: jest.fn(), getUTxO: () => null
    };
    let scanner: any;
    const logs: { event?: string; message: string; category?: string }[] = [];
    jest.isolateModules(() => {
        const redis = require('../stores/redis');
        const repository = require('../repositories/handlesRepository');
        redis.RedisHandlesStore.mockImplementation(() => store);
        redis.getHandlesStore.mockImplementation(() => store);
        repository.HandlesRepository.mockImplementation(() => repo);
        const { Logger } = require('@koralabs/kora-labs-common');
        jest.spyOn(Logger, 'log').mockImplementation((entry: any) => { logs.push(entry); });
        scanner = require('./scanner.app');
    });
    return { scan: () => scanner.Internal.scan(), koios, metrics, stored, logs, warns: () => logs.filter((l) => l.event === 'scannerLambda.koiosTxHeld') };
};

afterEach(() => { process.env = originalEnv; global.fetch = originalFetch; jest.restoreAllMocks(); });

describe('scanner: a streamed block that needs Koios', () => {
    it('holds before it while Koios lacks a transaction, warns once, then stores both records as Koios has them', async () => {
        const { scan, koios, metrics, stored, warns } = setup();
        for (let run = 1; run <= 7; run++) {
            await scan();
            expect([metrics.currentSlot, metrics.currentBlockHash]).toEqual([100, hashOf('a')]);
            expect(warns()).toHaveLength(run < 5 ? 0 : 1);
        }
        expect(warns()[0].message).toContain(hashOf('b'));
        expect(stored.map((u) => u.tx_id)).toEqual([hashOf('1')]);

        koios.answer = (hash) => Response.json([koiosRecord(hash[0])]);
        koios.reads.length = 0;
        await scan();
        expect(koios.reads).toEqual([hashOf('2'), hashOf('3')]);
        expect([metrics.currentSlot, metrics.currentBlockHash]).toEqual([140, hashOf('b')]);
        expect(stored.slice(1).map((u) => [u.tx_id, u.script])).toEqual([[hashOf('2'), { type: 'timelock', cbor: script.bytes }], [hashOf('3'), { type: 'timelock', cbor: script.bytes }]]);
    });

    it.each([
        ['an outage', () => new Response('{}', { status: 503 })],
        ['a 429 with a long stated wait', () => new Response('{}', { status: 429, headers: { 'Retry-After': '3600' } })]
    ])('does not pass the block during %s', async (_name, reply) => {
        const { scan, koios, metrics, stored } = setup();
        koios.answer = reply;
        await expect(scan()).resolves.toBe(false);
        expect([metrics.currentSlot, metrics.currentBlockHash]).toEqual([100, hashOf('a')]);
        expect(stored.map((u) => u.tx_id)).toEqual([hashOf('1')]);
        expect(metrics.lockLambdas).toBe(LockedLambdaReason.UNLOCKED);
    }, 30_000);
});
