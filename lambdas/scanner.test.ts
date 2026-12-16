import { AssetNameLabel, HANDLE_POLICIES, IndexNames, LockedLambdaReason, UTxOFunctionName } from '@koralabs/kora-labs-common';
import { HandlesRepository } from '../repositories/handlesRepository';
import { getHandleNameFromAssetName } from '../services/ogmios/utils';
import { getHandlesStore, RedisHandlesStore } from '../stores/redis';
import { getApiMptRebuildPendingKey, getApiScannerLeaseKey, getApiScannerPublicationKey, getApiScannerRecoveryKey } from '../stores/redis/keys';
import * as helpers from '../utils/helpers';
import * as demeterService from '../services/demeter/utxorpc.service';
import type { KoiosTxInfo } from '../interfaces/provider.interface';

jest.mock('../utils/helpers');
jest.mock('../stores/redis');
jest.mock('../repositories/handlesRepository');
jest.mock('../services/ogmios/utils');
jest.mock('../services/demeter/utxorpc.service');

const mockedDemeter = demeterService as jest.Mocked<typeof demeterService>;

const mockedHelpers = helpers as jest.Mocked<typeof helpers>;
const mockedGetHandleNameFromAssetName = getHandleNameFromAssetName as jest.Mock;
const MockedStoreClass = RedisHandlesStore as unknown as jest.Mock;
const MockedRepoClass = HandlesRepository as unknown as jest.Mock;

const policy = 'policy';
const knownAddress = 'addr_test1qzdzhdzf9ud8k2suzryvcdl78l3tfesnwp962vcuh99k8z834r3hjynmsy2cxpc04a6dkqxcsr29qfl7v9cmrd5mm89qfmc97q';

const buildUtxo = ({
    id,
    slot,
    blockHash,
    assetName
}: {
    id: string;
    slot: number;
    blockHash: string;
    assetName: string;
}) =>
    ({
        id,
        tx_id: id.split('#')[0],
        index: Number(id.split('#')[1] ?? 0),
        slot,
        blockHash,
        blockNum: 1,
        address: knownAddress,
        lovelace: 1,
        handles: [[policy, [assetName]]],
        mint: [[policy, [assetName]]],
        metadata: {
            '721': {
                [policy]: {
                    [assetName]: {
                        name: '$mock',
                        image: 'ipfs://mock',
                        mediaType: 'image/png',
                        og: 0,
                        og_number: 0,
                        rarity: 'basic',
                        length: 4,
                        characters: 'letters',
                        numeric_modifiers: '',
                        version: 1
                    }
                }
            }
        }
    }) as any;

const originalFetch = global.fetch;

const loadScannerModule = () => {
    let scannerModule: any;
    jest.dontMock('../utils/helpers');
    jest.isolateModules(() => {
        const transport: typeof helpers = require('../utils/helpers');
        // Existing Koios data/error fixtures now sit at the HTTP boundary. The real
        // helper's response registration/admission must not be mocked with its old gate.
        for (const name of Object.keys(transport) as (keyof typeof helpers)[]) {
            if (name !== 'fetchKoios') Object.assign(transport, { [name]: mockedHelpers[name] });
        }
        global.fetch = jest.fn(async (input, init) => {
            const url = new URL(String(input));
            if (!url.hostname.endsWith('.koios.rest')) throw new Error(`Unexpected test network request: ${url}`);
            const path = url.pathname.replace('/api/v1/', '') + url.search;
            try {
                const data = await mockedHelpers.fetchKoios(path, init?.method ?? 'GET', init?.body as string | undefined);
                return new Response(data == null ? '' : JSON.stringify(data));
            } catch (error) {
                const failure = error as { status?: number; statusText?: string; retryAfterMs?: number; koiosResponse?: unknown; message?: string };
                if (!failure.status) throw error;
                const headers = new Headers();
                if (failure.retryAfterMs !== undefined) headers.set('Retry-After', `${failure.retryAfterMs / 1000}`);
                return new Response(JSON.stringify(failure.koiosResponse ?? { message: failure.message }), {
                    status: failure.status, statusText: failure.statusText, headers
                });
            }
        });
        scannerModule = {
            ...require('./scanner.app'),
            ProviderSourceProofError: require('../utils/providerSourceProofError').ProviderSourceProofError
        };
    });
    return scannerModule;
};

afterEach(() => { global.fetch = originalFetch; });

const setup = ({ whitelistedApiKeys = 'allowed-key' }: { whitelistedApiKeys?: string } = {}) => {
    process.env.WHITELISTED_API_KEYS = whitelistedApiKeys;
    const pipelineResponses: any[] = [];
    const kvStore = new Map<string, string>();
    const store = {
        initialize: jest.fn(),
        getValuesFromIndexedSet: jest.fn(),
        getValuesFromOrderedSet: jest.fn(),
        getHashFromIndex: jest.fn(),
        pipeline: jest.fn((commands: CallableFunction) => {
            commands();
            return pipelineResponses.shift() ?? [];
        }),
        redisClientCall: jest.fn((cmd: string, ...args: any[]) => {
            if (cmd === 'set') {
                const [key, value, options] = args;
                const existing = kvStore.get(key);
                if (options?.conditionalSet === 'onlyIfDoesNotExist') {
                    if (existing !== undefined) return null;
                    kvStore.set(key, value);
                    return 'OK';
                }
                if (options?.conditionalSet === 'onlyIfEqual') {
                    if (existing !== options.comparisonValue) return null;
                    kvStore.set(key, value);
                    return 'OK';
                }
                kvStore.set(key, value);
                return 'OK';
            }
            if (cmd === 'get') {
                const [key] = args;
                return key === getApiScannerPublicationKey() ? (kvStore.get(key) ?? null) : kvStore.get(key);
            }
            if (cmd === 'pexpire') {
                const [key] = args;
                return kvStore.has(key) ? 1 : 0;
            }
            if (cmd === 'del') {
                const [keys] = args as [string[]];
                for (const key of keys) kvStore.delete(key);
                return keys.length;
            }
            if (cmd === 'customCommand') {
                // Fake-evaluate the EVAL script forms the scanner uses for
                // atomic lease renew/release. Only handles the scripts actually
                // shipped in scanner.app.ts; unknown scripts return undefined.
                const [cmdArgs] = args as [string[]];
                if (cmdArgs?.[0] === 'EVAL' && cmdArgs[2] === '2' && cmdArgs[1].includes("PSETEX', KEYS[1], ttl")) {
                    const [, , , leaseKey, ticketKey, owner, closingOwner] = cmdArgs;
                    if (kvStore.get(leaseKey) !== owner) return 0;
                    if (kvStore.has(ticketKey)) return -1;
                    kvStore.set(leaseKey, closingOwner);
                    return 1;
                }
                if (cmdArgs?.[0] === 'EVAL' && cmdArgs[2] === '1') {
                    const script = `${cmdArgs[1] ?? ''}`;
                    const key = cmdArgs[3];
                    const owner = cmdArgs[4];
                    const ttl = cmdArgs[5];
                    if (script.includes('PEXPIRE')) {
                        return kvStore.get(key) === owner && ttl ? 1 : 0;
                    }
                    if (script.includes('DEL')) {
                        if (kvStore.get(key) === owner) {
                            kvStore.delete(key);
                            return 1;
                        }
                        return 0;
                    }
                }
                return undefined;
            }
            return undefined;
        }),
        removeValueFromIndexedSet: jest.fn(),
        getIndexSchemaVersion: jest.fn().mockReturnValue(1),
        getUTxOSchemaVersion: jest.fn().mockReturnValue(1),
        repopulateIndexesFromUTxOs: jest.fn(),
        getKeysFromIndex: jest.fn().mockReturnValue([]),
        getMptRootHash: jest.fn().mockReturnValue(undefined),
        setMptRootHash: jest.fn(),
        recordScannedBlock: jest.fn(),
        addScannedBlocks: jest.fn(),
        getScannedBlockHashesInRange: jest.fn().mockReturnValue(new Set<string>()),
        listAllScannedBlocks: jest.fn().mockReturnValue([]),
        trimScannedBlocksToRecent: jest.fn(),
        recordHandleBurn: jest.fn(),
        listHandleBurns: jest.fn().mockReturnValue([]),
        removeHandleBurns: jest.fn()
    };

    const handlesRepo = {
        initialize: jest.fn().mockResolvedValue(undefined),
        addMintDataFromUTxOs: jest.fn().mockImplementation((utxos: any[]) => utxos),
        addUTxO: jest.fn(),
        addUTxOsWithMintData: jest.fn(),
        addUTxOsWithMintDataAndUpdateIndexes: jest.fn(),
        getHandle: jest.fn(),
        getHandleMintingData: jest.fn(),
        getMetrics: jest.fn().mockReturnValue({
            currentSlot: 130,
            currentBlockHash: 'start_hash',
            utxoSchemaVersion: 1,
            indexSchemaVersion: 1,
            lastMaxRollbackCheck: Date.now(),
            lockLambdas: LockedLambdaReason.UNLOCKED
        }),
        getStartingPoint: jest.fn().mockResolvedValue({ id: 'start_hash', slot: 130 }),
        getUTxO: jest.fn(),
        removeHandle: jest.fn(),
        removeUTxO: jest.fn(),
        removeUTxOs: jest.fn(),
        setMetrics: jest.fn(),
        updateHandleIndexes: jest.fn(),
        updateHolder: jest.fn(),
        isCaughtUp: jest.fn().mockReturnValue(false)
    };

    MockedStoreClass.mockImplementation(() => store);
    (getHandlesStore as jest.Mock).mockImplementation(() => store);
    MockedRepoClass.mockImplementation(() => handlesRepo);
    mockedHelpers.blockfrostApiCall.mockResolvedValue({ ok: true, json: async () => ({ height: 5000 }) } as any);
    mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'provider_block', slot: 100 }] as never);
    mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);
    mockedHelpers.fetchKoios.mockResolvedValue([] as never);
    mockedHelpers.fetchBlockfrostTxHashes.mockResolvedValue([] as never);
    mockedHelpers.fetchBlockfrostTxInfo.mockResolvedValue({ tx_hash: '', block_hash: '', block_height: 0, valid_contract: true, absolute_slot: 0, inputs: [], outputs: [], assets_minted: [], metadata: {}, reference_inputs: [] } as never);
    mockedHelpers.fetchBlockfrostDatumCbor.mockResolvedValue(null as never);
    mockedDemeter.isDemeterScannerEnabled.mockReturnValue(false);
    mockedGetHandleNameFromAssetName.mockImplementation((assetName: string) => ({
        name: assetName,
        ownerTokenHex: assetName,
        isCip67: false,
        assetLabel: null
    }));

    return {
        handlesRepo,
        pipelineResponses,
        scannerModule: loadScannerModule(),
        store
    };
};

describe('Scanner lambda unit tests', () => {
    it('does not construct scanner dependencies while importing scanner app', () => {
        jest.isolateModules(() => {
            require('./scanner.app');
        });

        expect(getHandlesStore).not.toHaveBeenCalled();
        expect(MockedRepoClass).not.toHaveBeenCalled();
    });

    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('exports lambdaHandler and Internal helpers', () => {
        const { scannerModule } = setup();
        expect(typeof scannerModule.lambdaHandler).toBe('function');
        expect(scannerModule.Internal).toEqual(
            expect.objectContaining({
                checkRollback: expect.any(Function),
                processRollback: expect.any(Function),
                processReindex: expect.any(Function),
                scan: expect.any(Function)
            })
        );
    });

    it.each([0, 1])('holds or resumes scanner initialization according to ticket acknowledgement (%i)', async acknowledged => {
        // Invariant: a new invocation cannot scan or initialize while an earlier publication remains unknown.
        // Removing the entry gate initializes even when the boundary returns unknown (0).
        const { store, handlesRepo, scannerModule } = setup();
        const ticket = { id: '00000000-0000-4000-8000-000000000000', start: { hash: 'a1'.repeat(32), slot: 100 },
            block: { hash: 'b2'.repeat(32), slot: 110, previousHash: 'a1'.repeat(32) }, snapshotGeneration: '' };
        store.redisClientCall('set', getApiScannerPublicationKey(), JSON.stringify(ticket));
        const call = store.redisClientCall.getMockImplementation()!;
        store.redisClientCall.mockImplementation((command: string, ...args: any[]) => {
            if (command === 'customCommand' && args[0][1].includes('h.publicationId ~= p.id')) {
                if (acknowledged) call('del', [getApiScannerPublicationKey()]);
                return acknowledged;
            }
            return call(command, ...args);
        });
        handlesRepo.getMetrics.mockReturnValue({ lockLambdas: LockedLambdaReason.ROLLBACK, currentSlot: 100 });
        await scannerModule.lambdaHandler({} as any, {} as any);
        if (acknowledged) {
            expect(handlesRepo.getMetrics).toHaveBeenCalled();
            expect(store.redisClientCall('get', getApiScannerPublicationKey())).toBeNull();
        } else {
            expect(handlesRepo.getMetrics).not.toHaveBeenCalled();
            expect(store.redisClientCall('get', getApiScannerPublicationKey())).toEqual(JSON.stringify(ticket));
        }
        expect(mockedHelpers.blockfrostApiCall).not.toHaveBeenCalled();
    });

    it('holds a sideload before initialization when an earlier publication is unresolved', async () => {
        // Invariant: reindex or import cannot overwrite an unresolved staged publication.
        // Removing the sideload gate reaches repository initialization and schema checks.
        const { store, handlesRepo, scannerModule } = setup();
        const ticket = { id: '00000000-0000-4000-8000-000000000000', start: { hash: 'a1'.repeat(32), slot: 100 },
            block: { hash: 'b2'.repeat(32), slot: 110, previousHash: 'a1'.repeat(32) }, snapshotGeneration: '' };
        store.redisClientCall('set', getApiScannerPublicationKey(), JSON.stringify(ticket));
        const call = store.redisClientCall.getMockImplementation()!;
        store.redisClientCall.mockImplementation((command: string, ...args: any[]) => {
            if (command === 'customCommand' && args[0][1].includes('h.publicationId ~= p.id')) return 0;
            return call(command, ...args);
        });
        await expect(scannerModule.runSideload('auto')).rejects.toThrow('publication outcome is unresolved');
        expect(handlesRepo.initialize).not.toHaveBeenCalled();
        expect(handlesRepo.getMetrics).not.toHaveBeenCalled();
        expect(store.getUTxOSchemaVersion).not.toHaveBeenCalled();
        expect(store.redisClientCall('get', getApiScannerPublicationKey())).toEqual(JSON.stringify(ticket));
        expect(mockedHelpers.fetchKoios).not.toHaveBeenCalled();
    });

    it('holds before initialization when the pending-ticket read has no worker reply', async () => {
        // Invariant: a missing worker response is not evidence that no publication is pending.
        // Treating undefined like Redis null would start initialization and fail these assertions.
        const { store, handlesRepo, scannerModule } = setup();
        const call = store.redisClientCall.getMockImplementation()!;
        store.redisClientCall.mockImplementation((command: string, ...args: any[]) => {
            if (command === 'get' && args[0] === getApiScannerPublicationKey()) return undefined;
            return call(command, ...args);
        });
        await expect(scannerModule.lambdaHandler({} as any, {} as any)).rejects.toThrow('Publication ticket read was not confirmed');
        expect(handlesRepo.getMetrics).not.toHaveBeenCalled();
        expect(handlesRepo.setMetrics).not.toHaveBeenCalled();
        expect(mockedHelpers.blockfrostApiCall).not.toHaveBeenCalled();
    });

    it('returns early when lambdas are locked', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ lockLambdas: LockedLambdaReason.ROLLBACK, currentSlot: 100 });

        await expect(scannerModule.lambdaHandler({} as any, {} as any)).resolves.toBeUndefined();

        expect(handlesRepo.getMetrics).toHaveBeenCalledTimes(1);
        expect(handlesRepo.setMetrics).not.toHaveBeenCalled();
        expect(mockedHelpers.blockfrostApiCall).not.toHaveBeenCalled();
    });

    it('runs short rollback path and unlocks after success', async () => {
        const { handlesRepo, pipelineResponses, scannerModule, store } = setup();
        store.getValuesFromOrderedSet.mockReturnValue(['utxo#0']);
        pipelineResponses.push([buildUtxo({ id: 'utxo#0', slot: 100, blockHash: 'provider_block', assetName: 'asset-a' })]);

        await scannerModule.Internal.checkRollback({ currentSlot: 130, lastMaxRollbackCheck: Date.now() });

        expect(mockedHelpers.fetchPaginatedResults).toHaveBeenCalledWith('blocks/4980/next', Infinity, { minIntervalMs: 0, beforeStart: expect.any(Function) });
        expect(handlesRepo.setMetrics).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ lockLambdas: LockedLambdaReason.ROLLBACK, lockLambdasTimestamp: expect.any(Number) })
        );
        expect(handlesRepo.setMetrics).toHaveBeenLastCalledWith({ lockLambdas: LockedLambdaReason.UNLOCKED });
    });

    it('ignores future provider blocks when comparing hashes', async () => {
        const { handlesRepo, pipelineResponses, scannerModule, store } = setup();
        // Anchor must be canonical for the missed-handles probe to run; an off-canonical anchor
        // triggers the anchor-orphaned short-circuit added to processRollback and skips block_txs.
        handlesRepo.getMetrics.mockReturnValue({ currentSlot: 130, currentBlockHash: 'provider_block', lockLambdas: LockedLambdaReason.UNLOCKED });
        store.getValuesFromOrderedSet.mockReturnValue(['utxo#0']);
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([
            { hash: 'provider_block', slot: 100 },
            { hash: 'future_block', slot: 200 }
        ] as never);
        pipelineResponses.push([buildUtxo({ id: 'utxo#0', slot: 100, blockHash: 'provider_block', assetName: 'asset-a' })]);

        await scannerModule.Internal.checkRollback({ currentSlot: 130, lastMaxRollbackCheck: Date.now() });

        expect(mockedHelpers.fetchKoios).toHaveBeenCalledWith('block_txs', 'POST', expect.any(String));
    });

    it('releases lock and keeps a lower-bound tip when rollback latest lookup fails', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({
            currentSlot: 130,
            lastSlot: 125,
            lockLambdas: LockedLambdaReason.UNLOCKED
        });
        mockedHelpers.blockfrostApiCall.mockResolvedValue({ ok: false } as any);

        await expect(scannerModule.Internal.checkRollback({ currentSlot: 130, lastMaxRollbackCheck: Date.now() })).resolves.toBeUndefined();

        expect(handlesRepo.setMetrics).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ lockLambdas: LockedLambdaReason.ROLLBACK, lockLambdasTimestamp: expect.any(Number) })
        );
        expect(handlesRepo.setMetrics).toHaveBeenCalledWith({
            lastSlot: 130,
            tipBlockHash: ''
        });
        expect(handlesRepo.setMetrics).toHaveBeenLastCalledWith({ lockLambdas: LockedLambdaReason.UNLOCKED });
    });

    it('does not ask hosted Koios for a tip when the Preview REST tip is unavailable during rollback', async () => {
        // Failure caught: a Demeter REST outage sending the rollback window sizing to preview.koios.rest.
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({
            currentSlot: 130,
            lastSlot: 125,
            lockLambdas: LockedLambdaReason.UNLOCKED
        });
        mockedHelpers.blockfrostApiCall.mockResolvedValue({ ok: false } as any);
        mockedHelpers.fetchKoios.mockResolvedValue([{ hash: 'koios_tip_hash', abs_slot: 130, block_height: 5000 }] as never);

        await expect(scannerModule.Internal.checkRollback({ currentSlot: 130, lastMaxRollbackCheck: Date.now() })).resolves.toBeUndefined();

        expect(mockedHelpers.fetchKoios).not.toHaveBeenCalled();
        expect(mockedHelpers.fetchPaginatedResults).not.toHaveBeenCalled();
        expect(handlesRepo.setMetrics).toHaveBeenCalledWith(expect.objectContaining({ lastSlot: 130, tipBlockHash: '' }));
    });

    it('filters unrelated handles from latest rollback UTxOs before index refresh', async () => {
        const { handlesRepo, pipelineResponses, scannerModule, store } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentSlot: 300, lastMaxRollbackCheck: Date.now(), lockLambdas: LockedLambdaReason.UNLOCKED });
        store.getValuesFromOrderedSet.mockReturnValue(['u1']);
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'provider_a', slot: 200 }] as never);

        mockedGetHandleNameFromAssetName.mockImplementation((assetName: string) => {
            if (assetName === 'asset-a') {
                return { name: 'handle-a', ownerTokenHex: 'asset-a', isCip67: false, assetLabel: null };
            }
            if (assetName === 'asset-z') {
                return { name: 'handle-z', ownerTokenHex: 'asset-z', isCip67: false, assetLabel: null };
            }
            return { name: assetName, ownerTokenHex: assetName, isCip67: false, assetLabel: null };
        });

        const mintToKeepForReplay = JSON.stringify({ created_slot: 150, metadata: {}, txHash: 'mint-b' });

        pipelineResponses.push(
            [buildUtxo({ id: 'u1', slot: 200, blockHash: 'api_a', assetName: 'asset-a' })],
            [{ name: 'handle-a', policy: 'policy-a', hex: 'asset-a', resolved_addresses: { ada: knownAddress } }],
            [new Set([mintToKeepForReplay])],
            [new Set(['handle-a'])],
            [],
            [new Set([mintToKeepForReplay])]
        );

        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs') return [{ tx_hash: 'provider_tx_1' }] as never;
            if (path === 'asset_utxos') return [{ tx_hash: 'tx_info_1' }] as never;
            if (path === 'tx_info' && body?.includes('provider_tx_1')) return [{ source: 'provider-tx-info' }] as never;
            if (path === 'tx_info' && body?.includes('tx_info_1')) return [{ source: 'from-tx-info' }] as never;
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockImplementation((txs: any[]) => {
            if (txs?.[0]?.source === 'provider-tx-info') {
                return [buildUtxo({ id: 'replay_block#0', slot: 201, blockHash: 'provider_a', assetName: 'asset-a' })] as never;
            }
            if (txs?.[0]?.source === 'from-tx-info') {
                const replayUtxo = buildUtxo({ id: 'replay_tx_info#0', slot: 202, blockHash: 'provider_a', assetName: 'asset-a' });
                replayUtxo.handles = [[policy, ['asset-a', 'asset-z']]];
                replayUtxo.mint = [[policy, ['asset-a', 'asset-z']]];
                return [replayUtxo] as never;
            }
            return [] as never;
        });

        await scannerModule.Internal.checkRollback({ currentSlot: 300, lastMaxRollbackCheck: Date.now() });

        expect(handlesRepo.updateHandleIndexes).toHaveBeenCalledTimes(1);
        const [updatedUtxo] = handlesRepo.updateHandleIndexes.mock.calls[0];
        expect(updatedUtxo.handles).toEqual([[policy, ['asset-a']]]);
        expect(updatedUtxo.mint).toEqual([[policy, ['asset-a']]]);
    });

    it('batches tx_info requests when tx hash payload grows', async () => {
        const { handlesRepo, pipelineResponses, scannerModule, store } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentSlot: 300, lastMaxRollbackCheck: Date.now(), lockLambdas: LockedLambdaReason.UNLOCKED });
        store.getValuesFromOrderedSet.mockReturnValue(['u1']);
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'provider_a', slot: 200 }] as never);

        mockedGetHandleNameFromAssetName.mockImplementation((assetName: string) => {
            if (assetName === 'asset-a') {
                return { name: 'handle-a', ownerTokenHex: 'asset-a', isCip67: false, assetLabel: null };
            }
            return { name: assetName, ownerTokenHex: assetName, isCip67: false, assetLabel: null };
        });

        pipelineResponses.push(
            [buildUtxo({ id: 'u1', slot: 200, blockHash: 'api_a', assetName: 'asset-a' })],
            [{ name: 'handle-a', policy: 'policy-a', hex: 'asset-a', resolved_addresses: { ada: knownAddress } }],
            [new Set([JSON.stringify({ created_slot: 150, metadata: {}, txHash: 'mint-a' })])],
            [new Set(['handle-a'])],
            [],
            [new Set([JSON.stringify({ created_slot: 150, metadata: {}, txHash: 'mint-a' })])]
        );

        mockedHelpers.fetchKoios.mockImplementation(async (path: string) => {
            if (path === 'asset_utxos') {
                return Array.from({ length: 140 }, (_, index) => ({
                    tx_hash: `${'a'.repeat(56)}${index.toString().padStart(8, '0')}`
                })) as never;
            }
            if (path === 'tx_info') return [] as never;
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);

        await scannerModule.Internal.checkRollback({ currentSlot: 300, lastMaxRollbackCheck: Date.now() });

        const txInfoCalls = mockedHelpers.fetchKoios.mock.calls.filter((call) => call[0] === 'tx_info');
        expect(txInfoCalls.length).toBeGreaterThan(1);
    });

    it('includes CIP67 companion assets in asset_utxos lookup payload', async () => {
        const { handlesRepo, pipelineResponses, scannerModule, store } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentSlot: 300, lastMaxRollbackCheck: Date.now(), lockLambdas: LockedLambdaReason.UNLOCKED });
        store.getValuesFromOrderedSet.mockReturnValue(['u1']);
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'provider_a', slot: 200 }] as never);

        const cip67OwnerToken = `${AssetNameLabel.LBL_222}616263`;
        const companion100 = `${AssetNameLabel.LBL_100}616263`;
        const companion001 = `${AssetNameLabel.LBL_001}616263`;

        mockedGetHandleNameFromAssetName.mockImplementation((assetName: string) => {
            if (assetName === cip67OwnerToken) {
                return {
                    name: 'abc',
                    ownerTokenHex: cip67OwnerToken,
                    isCip67: true,
                    assetLabel: AssetNameLabel.LBL_222
                };
            }
            return { name: assetName, ownerTokenHex: assetName, isCip67: false, assetLabel: null };
        });

        pipelineResponses.push(
            [buildUtxo({ id: 'u1', slot: 200, blockHash: 'api_a', assetName: cip67OwnerToken })],
            [{ name: 'abc', policy: 'policy-a', hex: cip67OwnerToken, resolved_addresses: { ada: knownAddress } }],
            [new Set([JSON.stringify({ created_slot: 150, metadata: {}, txHash: 'mint-a' })])],
            [new Set(['abc'])],
            [],
            [new Set([JSON.stringify({ created_slot: 150, metadata: {}, txHash: 'mint-a' })])]
        );

        mockedHelpers.fetchKoios.mockResolvedValue([] as never);
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);

        await scannerModule.Internal.checkRollback({ currentSlot: 300, lastMaxRollbackCheck: Date.now() });

        const assetUtxoCall = mockedHelpers.fetchKoios.mock.calls.find((call) => call[0] === 'asset_utxos');
        expect(assetUtxoCall).toBeDefined();
        const parsedBody = JSON.parse(assetUtxoCall![2] as string);
        expect(parsedBody._asset_list).toEqual(
            expect.arrayContaining([
                ['policy-a', cip67OwnerToken],
                ['policy-a', companion100],
                ['policy-a', companion001]
            ])
        );
    });

    it('processReindex calls repopulateIndexesFromUTxOs with bound handlers', async () => {
        const { handlesRepo, scannerModule, store } = setup();

        await scannerModule.Internal.processReindex();

        expect(store.repopulateIndexesFromUTxOs).toHaveBeenCalledWith(
            expect.objectContaining({
                [UTxOFunctionName.ADD_UTXO]: expect.any(Function),
                [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: expect.any(Function)
            })
        );
        const callArgs = store.repopulateIndexesFromUTxOs.mock.calls[0][0];
        callArgs[UTxOFunctionName.ADD_UTXO]({});
        callArgs[UTxOFunctionName.UPDATE_HANDLE_INDEXES]({});
        expect(handlesRepo.addUTxO).toHaveBeenCalledWith({});
        expect(handlesRepo.updateHandleIndexes).toHaveBeenCalledWith({});
    });

    it('processReindex unlocks with new index schema version', async () => {
        const { handlesRepo, scannerModule, store } = setup();
        store.getIndexSchemaVersion.mockReturnValue(3);

        await scannerModule.Internal.processReindex();

        expect(handlesRepo.setMetrics).toHaveBeenCalledWith({ indexSchemaVersion: 3 });
        expect(handlesRepo.setMetrics).toHaveBeenLastCalledWith({ lockLambdas: LockedLambdaReason.UNLOCKED });
    });

    it('processReindex unlocks lambdas when repopulation fails', async () => {
        const { handlesRepo, scannerModule, store } = setup();
        store.repopulateIndexesFromUTxOs.mockImplementation(() => {
            throw new Error('Reindex failed');
        });

        await expect(scannerModule.Internal.processReindex()).rejects.toThrow('Reindex failed');

        expect(handlesRepo.setMetrics).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ lockLambdas: LockedLambdaReason.REINDEX, lockLambdasTimestamp: expect.any(Number) })
        );
        expect(handlesRepo.setMetrics).toHaveBeenNthCalledWith(2, { lockLambdas: LockedLambdaReason.UNLOCKED });
    });

    it('splits oversized rollback handle payloads into multiple asset_utxos requests', async () => {
        const { handlesRepo, pipelineResponses, scannerModule, store } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentSlot: 300, lastMaxRollbackCheck: Date.now(), lockLambdas: LockedLambdaReason.UNLOCKED });
        store.getValuesFromOrderedSet.mockReturnValue(['u1']);
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'provider_a', slot: 200 }] as never);

        mockedGetHandleNameFromAssetName.mockImplementation((assetName: string) => {
            if (assetName === 'asset-a') return { name: 'handle-a', ownerTokenHex: 'asset-a', isCip67: false, assetLabel: null };
            return { name: assetName, ownerTokenHex: assetName, isCip67: false, assetLabel: null };
        });

        const oversizedStoredHandles = Array.from({ length: 3 }, (_, index) => ({
            name: `handle-${index}`,
            policy: `policy-${index}${'p'.repeat(2400)}`,
            hex: `hex-${index}${'h'.repeat(2400)}`,
            resolved_addresses: { ada: knownAddress }
        }));

        pipelineResponses.push(
            // Stored UTxO points at 'api_a', but canonical is 'provider_a' → u1 is orphaned.
            // Orphaning is the trigger for drift-candidate enumeration; without it, the new
            // delta-based processRollback would short-circuit before reaching Phase 4 batching.
            [buildUtxo({ id: 'u1', slot: 200, blockHash: 'api_a', assetName: 'asset-a' })],
            oversizedStoredHandles
        );

        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs') return [{ tx_hash: 'provider_tx_1' }] as never;
            if (path === 'asset_utxos') return [{ tx_hash: 'latest_tx_1' }] as never;
            if (path === 'tx_info' && body?.includes('provider_tx_1')) return [{ source: 'provider' }] as never;
            if (path === 'tx_info' && body?.includes('latest_tx_1')) return [{ source: 'latest' }] as never;
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockImplementation((txs: any[]) => {
            if (txs?.[0]?.source === 'provider' || txs?.[0]?.source === 'latest') {
                return [buildUtxo({ id: 'u1', slot: 200, blockHash: 'provider_a', assetName: 'asset-a' })] as never;
            }
            return [] as never;
        });

        await scannerModule.Internal.checkRollback({ currentSlot: 300, lastMaxRollbackCheck: Date.now() });

        const assetUtxoCalls = mockedHelpers.fetchKoios.mock.calls.filter((call) => call[0] === 'asset_utxos');
        expect(assetUtxoCalls.length).toBeGreaterThan(1);
    });

    it('parses retrieved minting data into mintValueIndex during rollback index refresh', async () => {
        const { handlesRepo, pipelineResponses, scannerModule, store } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentSlot: 300, lastMaxRollbackCheck: Date.now(), lockLambdas: LockedLambdaReason.UNLOCKED });
        store.getValuesFromOrderedSet.mockReturnValue(['u1']);
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'provider_a', slot: 200 }] as never);

        mockedGetHandleNameFromAssetName.mockImplementation((assetName: string) => {
            if (assetName === 'asset-a') return { name: 'handle-a', ownerTokenHex: 'asset-a', isCip67: false, assetLabel: null };
            return { name: assetName, ownerTokenHex: assetName, isCip67: false, assetLabel: null };
        });

        const retainedMintData = JSON.stringify({ created_slot: 150, metadata: { test: true }, txHash: 'mint-seed' });
        const parsedMintData = JSON.stringify({ created_slot: 140, metadata: { nft: 'value' }, txHash: 'mint-parsed' });

        pipelineResponses.push(
            [buildUtxo({ id: 'u1', slot: 200, blockHash: 'api_a', assetName: 'asset-a' })],
            [{ name: 'handle-a', policy: 'policy-a', hex: 'asset-a', resolved_addresses: { ada: knownAddress } }],
            [new Set([retainedMintData])],
            [new Set(['handle-a'])],
            [],
            [],
            [new Set([parsedMintData])]
        );

        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs') return [{ tx_hash: 'provider_tx_1' }] as never;
            if (path === 'asset_utxos') return [{ tx_hash: 'latest_tx_1' }] as never;
            if (path === 'tx_info' && body?.includes('provider_tx_1')) return [{ source: 'provider' }] as never;
            if (path === 'tx_info' && body?.includes('latest_tx_1')) return [{ source: 'latest' }] as never;
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockImplementation((txs: any[]) => {
            if (txs?.[0]?.source === 'provider') {
                return [buildUtxo({ id: 'replay_provider#0', slot: 201, blockHash: 'provider_a', assetName: 'asset-a' })] as never;
            }
            if (txs?.[0]?.source === 'latest') {
                return [buildUtxo({ id: 'replay_latest#0', slot: 202, blockHash: 'provider_a', assetName: 'asset-a' })] as never;
            }
            return [] as never;
        });

        await scannerModule.Internal.checkRollback({ currentSlot: 300, lastMaxRollbackCheck: Date.now() });

        expect(handlesRepo.addMintDataFromUTxOs).toHaveBeenCalledWith([expect.objectContaining({ id: 'replay_latest#0' })]);
        expect(handlesRepo.updateHandleIndexes).toHaveBeenCalledTimes(1);
        const [, mintValueIndex] = handlesRepo.updateHandleIndexes.mock.calls[0];
        expect(mintValueIndex.get('handle-a')).toEqual([
            { created_slot: 140, metadata: { nft: 'value' }, txHash: 'mint-parsed' }
        ]);
    });

    it('scan logs when there are no new blocks to process', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({
            currentBlockHash: 'start_hash',
            currentSlot: 130,
            lockLambdas: LockedLambdaReason.UNLOCKED
        });
        mockedHelpers.blockfrostApiCall.mockResolvedValue({
            ok: true,
            json: async () => ({ hash: 'tip_hash', slot: 130, height: 5000 })
        } as never);
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([] as never);

        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();
            expect(logSpy.mock.calls.some(([entry]) => `${entry}`.includes('No new blocks to process from start_hash'))).toBe(true);
        } finally {
            logSpy.mockRestore();
        }

        expect(handlesRepo.setMetrics).toHaveBeenCalledWith({
            lastSlot: 130,
            tipBlockHash: 'tip_hash'
        });
        const txInfoCalls = mockedHelpers.fetchKoios.mock.calls.filter((call) => call[0] === 'tx_info');
        expect(txInfoCalls).toHaveLength(0);
    });

    it('scan keeps advancing a lower-bound tip when blocks/latest is unavailable and there are no forward blocks', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({
            currentBlockHash: 'start_hash',
            currentSlot: 130,
            lastSlot: 125,
            lockLambdas: LockedLambdaReason.UNLOCKED
        });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([] as never);
        mockedHelpers.blockfrostApiCall.mockResolvedValue({ ok: false } as never);

        await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();

        expect(handlesRepo.setMetrics).toHaveBeenCalledWith({
            lastSlot: 130,
            tipBlockHash: ''
        });
    });

    it('scan keeps an unknown tip instead of asking hosted Koios when the Preview REST tip is unavailable', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({
            currentBlockHash: 'start_hash',
            currentSlot: 130,
            lastSlot: 125,
            lockLambdas: LockedLambdaReason.UNLOCKED
        });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([] as never);
        mockedHelpers.blockfrostApiCall.mockResolvedValue({ ok: false } as never);
        mockedHelpers.fetchKoios.mockResolvedValue([{ hash: 'koios_tip_hash', abs_slot: 130, block_height: 5000 }] as never);

        await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();

        expect(mockedHelpers.fetchKoios).not.toHaveBeenCalled();
        expect(handlesRepo.setMetrics).toHaveBeenCalledWith({ lastSlot: 130, tipBlockHash: '' });
    });

    it('scan realigns stale head metrics when rollback state already matches provider', async () => {
        const { handlesRepo, pipelineResponses, scannerModule, store } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'stale_hash', currentSlot: 100, lockLambdas: LockedLambdaReason.UNLOCKED });
        store.getValuesFromOrderedSet.mockReturnValue(['u1']);

        mockedHelpers.fetchPaginatedResults
            .mockResolvedValueOnce([] as never)
            .mockResolvedValueOnce([{ hash: 'provider_block', slot: 100 }] as never);
        mockedHelpers.blockfrostApiCall.mockResolvedValue({ ok: true, json: async () => ({ slot: 103, height: 5000, hash: 'tip_hash' }) } as never);

        pipelineResponses.push(
            [buildUtxo({ id: 'u1', slot: 100, blockHash: 'provider_block', assetName: 'asset-a' })],
            [{ name: 'asset-a', policy: 'policy-a', hex: 'asset-a', resolved_addresses: { ada: knownAddress } }]
        );

        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs') return [{ tx_hash: 'provider_tx_1' }] as never;
            if (path === 'asset_utxos') return [{ tx_hash: 'provider_tx_1' }] as never;
            if (path === 'tx_info' && body?.includes('provider_tx_1')) return [{ source: 'provider' }] as never;
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockImplementation((txs: any[]) => {
            if (txs?.[0]?.source === 'provider') {
                return [buildUtxo({ id: 'u1', slot: 100, blockHash: 'provider_block', assetName: 'asset-a' })] as never;
            }
            return [] as never;
        });

        await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();

        expect(handlesRepo.setMetrics).toHaveBeenCalledWith(
            expect.objectContaining({
                currentBlockHash: 'provider_block',
                currentSlot: 100,
                tipBlockHash: 'tip_hash',
                lastSlot: 103
            })
        );
    });

    it('skips missed-handles probe and snaps head when currentBlockHash is off-canonical', async () => {
        // Regression: the rollback recovery used to fan out to a block_txs probe over every
        // unseen canonical block in the window when stored UTxOs all had canonical blockHashes
        // — even when our anchor itself was off-canonical (Phase 2 orphan check on stored UTxOs
        // can't see this case because a handle-free orphaned anchor block leaves no stored
        // refs). On a deep gap that probe burned the Lambda deadline and west mainnet looped on
        // recovery for hours without persisting progress. Forward-scan from the snapped
        // canonical predecessor is sufficient — skip the probe.
        const { handlesRepo, pipelineResponses, scannerModule, store } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'orphaned_anchor', currentSlot: 100, lockLambdas: LockedLambdaReason.UNLOCKED });
        store.getValuesFromOrderedSet.mockReturnValue(['u1']);
        // 1279 in-window canonical blocks already scanned, 1 unseen → would trigger the
        // expensive missed-handles probe in the pre-fix path.
        store.getScannedBlockHashesInRange.mockReturnValue(new Set(['canonical_at_100']));

        mockedHelpers.fetchPaginatedResults
            .mockResolvedValueOnce([] as never)
            .mockResolvedValueOnce([
                { hash: 'unseen_canonical', slot: 90 },
                { hash: 'canonical_at_100', slot: 100 }
            ] as never);
        mockedHelpers.blockfrostApiCall.mockResolvedValue({ ok: true, json: async () => ({ slot: 103, height: 5000, hash: 'tip_hash' }) } as never);

        // Stored UTxOs all carry canonical blockHashes → orphanedUtxos is empty, so the only
        // path that would have triggered the probe pre-fix was the unseen-canonical-blocks
        // branch. Post-fix that branch is gated on !anchorOrphaned and stays cold.
        pipelineResponses.push([buildUtxo({ id: 'u1', slot: 100, blockHash: 'canonical_at_100', assetName: 'asset-a' })]);

        await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();

        // Externally visible outcome 1: head snapped to the latest canonical predecessor in-window.
        expect(handlesRepo.setMetrics).toHaveBeenCalledWith(
            expect.objectContaining({
                currentBlockHash: 'canonical_at_100',
                currentSlot: 100
            })
        );
        // Externally visible outcome 2: missed-handles probe (block_txs) was NOT issued.
        // Negative control: removing the !anchorOrphaned guard in processRollback would route
        // through getBatchedTxHashesWithFallback, calling fetchKoios('block_txs', ...).
        const blockTxsCalls = mockedHelpers.fetchKoios.mock.calls.filter((call) => call[0] === 'block_txs');
        expect(blockTxsCalls).toHaveLength(0);
    });

    it('flags MPT rebuild pending when buildAndStoreMptRootHash throws in scan finally', async () => {
        // Regression: previously the catch block only logged and the stale stored hash stayed
        // pinned until a future slot-advancing scan happened to succeed. /mpt-root would report
        // calc≠datum drift in the meantime with no operator-actionable signal beyond the log.
        const { handlesRepo, scannerModule, store } = setup();
        // Slot advances within this scan: getMetrics returns 100 at scan_start (line 1153) and
        // 105 in the finally block — that asymmetry is what triggers buildAndStoreMptRootHash
        // pre-fix as well.
        handlesRepo.getMetrics
            .mockReturnValueOnce({ currentSlot: 100, currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED })
            .mockReturnValue({ currentSlot: 105, currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.SCANNING });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([] as never);
        mockedHelpers.blockfrostApiCall.mockResolvedValue({ ok: true, json: async () => ({ slot: 105, height: 5000, hash: 'tip_hash' }) } as never);
        store.setMptRootHash.mockImplementation(() => {
            throw new Error('valkey blip');
        });

        await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();

        // Externally visible outcome: pending flag set in Valkey for next invocation.
        // Negative control: without `setMptRebuildPending()` in the catch block, the kvStore
        // would not contain MPT_REBUILD_PENDING_KEY and a stale hash could pin indefinitely.
        const pendingKey = getApiMptRebuildPendingKey();
        const pendingFlag = store.redisClientCall('get', pendingKey);
        expect(pendingFlag).toBe('1');
    });

    it('retries MPT rebuild on next invocation when pending flag is set, even with no slot advance', async () => {
        // Regression: the rebuild used to gate strictly on (endingCurrentSlot !== startingCurrentSlot).
        // A failure that flagged for retry would only get retried on the next slot-advancing scan.
        // On a quiet network this could leave the stale hash pinned for minutes-to-hours. The
        // retry path must fire on any invocation while the flag is set.
        const { handlesRepo, scannerModule, store } = setup();
        // Pre-set the pending flag — simulating a previous invocation's failure.
        const pendingKey = getApiMptRebuildPendingKey();
        store.redisClientCall('set', pendingKey, '1');
        // Slot does NOT advance: same currentSlot at scan_start and at finally.
        handlesRepo.getMetrics.mockReturnValue({ currentSlot: 100, currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([] as never);
        mockedHelpers.blockfrostApiCall.mockResolvedValue({ ok: true, json: async () => ({ slot: 100, height: 5000, hash: 'tip_hash' }) } as never);

        await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();

        // Externally visible outcome 1: the rebuild ran (store.setMptRootHash was called).
        // Negative control: without the `|| rebuildPending` clause in the finally guard, no slot
        // change means no rebuild attempt and setMptRootHash stays uncalled.
        expect(store.setMptRootHash).toHaveBeenCalledTimes(1);
        // Externally visible outcome 2: flag cleared after successful rebuild.
        expect(store.redisClientCall('get', pendingKey)).toBeUndefined();
    });

    it('scan runs rollback when stale head is far behind tip', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'stale_hash', currentSlot: 100, lockLambdas: LockedLambdaReason.UNLOCKED });

        mockedHelpers.fetchPaginatedResults
            .mockResolvedValueOnce([] as never)
            .mockResolvedValueOnce([] as never);
        mockedHelpers.blockfrostApiCall.mockImplementation(async (endpoint: string) => {
            if (endpoint === 'blocks/latest') return { ok: true, json: async () => ({ slot: 1000, height: 5000 }) } as any;
            return { ok: true, json: async () => ({}) } as any;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);

        await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();

        expect(mockedHelpers.fetchPaginatedResults).toHaveBeenNthCalledWith(1, 'blocks/stale_hash/next', 721, { minIntervalMs: 0, beforeStart: expect.any(Function) });
        expect(mockedHelpers.fetchPaginatedResults).toHaveBeenNthCalledWith(2, 'blocks/2840/next', Infinity, { minIntervalMs: 0, beforeStart: expect.any(Function) });
        const txInfoCalls = mockedHelpers.fetchKoios.mock.calls.filter((call) => call[0] === 'tx_info');
        expect(txInfoCalls).toHaveLength(0);
    });

    it('scan processes burns, updates, spent inputs, and unlocks', async () => {
        const { handlesRepo, pipelineResponses, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });

        mockedHelpers.fetchPaginatedResults.mockResolvedValue([
            { hash: 'block_newer', slot: 101, confirmations: 5 },
            { hash: 'block_older', slot: 100, confirmations: 1 }
        ] as never);
        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs') {
                const parsedBody = JSON.parse(body ?? '{}');
                return (parsedBody._block_hashes ?? []).flatMap((blockHash: string) => {
                    if (blockHash === 'block_newer') return [{ tx_hash: 'tx_newer' }];
                    if (blockHash === 'block_older') return [{ tx_hash: 'tx_older' }];
                    return [];
                }) as never;
            }
            if (path === 'tx_info') {
                const parsedBody = JSON.parse(body ?? '{}');
                return (parsedBody._tx_hashes ?? []).flatMap((txHash: string) => {
                    if (txHash === 'tx_newer') return [{ tx_hash: 'tx_newer', block_hash: 'block_newer', valid_contract: true, inputs: [{ tx_hash: 'input_newer', tx_index: 0 }] }];
                    if (txHash === 'tx_older') return [{ tx_hash: 'tx_older', block_hash: 'block_older', valid_contract: true, inputs: [{ tx_hash: 'input_older', tx_index: 1 }] }];
                    return [];
                }) as never;
            }
            return [] as never;
        });
        mockedGetHandleNameFromAssetName.mockImplementation((assetName: string) => {
            if (assetName === 'burn-hex') return { name: 'burn-handle', ownerTokenHex: 'burn-hex', isCip67: false, assetLabel: null };
            return { name: assetName, ownerTokenHex: assetName, isCip67: false, assetLabel: null };
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockImplementation((txs: any[]) => {
            const blockHash = txs?.[0]?.block_hash;
            if (blockHash === 'block_newer') {
                const utxo = buildUtxo({ id: 'scan_newer#0', slot: 101, blockHash: 'block_newer', assetName: 'asset-a' });
                utxo.burn = [[policy, ['burn-hex']]];
                return [utxo] as never;
            }
            const utxo = buildUtxo({ id: 'scan_older#0', slot: 100, blockHash: 'block_older', assetName: 'asset-b' });
            utxo.burn = [];
            return [utxo] as never;
        });

        pipelineResponses.push([{ name: 'burn-handle' }], [], [], []);

        await scannerModule.Internal.scan();

        expect(handlesRepo.removeHandle).toHaveBeenCalledWith({ name: 'burn-handle' });
        expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).toHaveBeenNthCalledWith(
            1,
            [expect.objectContaining({ id: 'scan_newer#0' })],
            expect.anything()
        );
        expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).toHaveBeenNthCalledWith(
            2,
            [expect.objectContaining({ id: 'scan_older#0' })],
            expect.anything()
        );
        const txInfoCalls = mockedHelpers.fetchKoios.mock.calls.filter((call) => call[0] === 'tx_info');
        expect(txInfoCalls).toHaveLength(1);
        expect(txInfoCalls[0][2]).toEqual(expect.stringContaining('tx_newer'));
        expect(txInfoCalls[0][2]).toEqual(expect.stringContaining('tx_older'));
        expect(handlesRepo.removeUTxOs).toHaveBeenNthCalledWith(1, ['input_newer#0']);
        expect(handlesRepo.removeUTxOs).toHaveBeenNthCalledWith(2, ['input_older#1']);
        expect(handlesRepo.setMetrics).toHaveBeenLastCalledWith({ lockLambdas: LockedLambdaReason.UNLOCKED });
        const txInfoCall = mockedHelpers.fetchKoios.mock.calls.find((call) => call[0] === 'tx_info');
        expect(txInfoCall).toBeDefined();
        expect(JSON.parse(txInfoCall![2] as string)).toEqual(expect.objectContaining({ _scripts: true }));
    });

    it('scan writes tip metrics from latest blockfrost tip (not chunk tail)', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'block_chunk_tail', slot: 101, confirmations: 5 }] as never);
        mockedHelpers.blockfrostApiCall.mockImplementation(async (endpoint: string) => {
            if (endpoint === 'blocks/latest') return { ok: true, json: async () => ({ hash: 'real_tip_hash', slot: 999 }) } as never;
            return { ok: true, json: async () => ({}) } as never;
        });
        mockedHelpers.fetchKoios.mockImplementation(async (path: string) => {
            if (path === 'block_txs') return [{ tx_hash: 'tx_1' }] as never;
            if (path === 'tx_info') return [{ tx_hash: 'tx_1', block_hash: 'block_chunk_tail', valid_contract: true, inputs: [] }] as never;
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);

        await scannerModule.Internal.scan();

        expect(handlesRepo.setMetrics).toHaveBeenCalledWith(
            expect.objectContaining({
                currentBlockHash: 'block_chunk_tail',
                currentSlot: 101,
                tipBlockHash: 'real_tip_hash',
                lastSlot: 999
            })
        );
    });

    it('scan advances the observed tip lower bound without trusting chunk tail as authoritative tip hash when blocks/latest fails', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({
            currentBlockHash: 'start_hash',
            lastSlot: 100,
            lockLambdas: LockedLambdaReason.UNLOCKED
        });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'block_chunk_tail', slot: 101, confirmations: 5 }] as never);
        mockedHelpers.blockfrostApiCall.mockResolvedValue({ ok: false } as never);
        mockedHelpers.fetchKoios.mockImplementation(async (path: string) => {
            if (path === 'block_txs') return [{ tx_hash: 'tx_1' }] as never;
            if (path === 'tx_info') return [{ tx_hash: 'tx_1', block_hash: 'block_chunk_tail', valid_contract: true, inputs: [] }] as never;
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);

        await scannerModule.Internal.scan();

        expect(handlesRepo.setMetrics).toHaveBeenCalledWith(
            expect.objectContaining({
                currentBlockHash: 'block_chunk_tail',
                currentSlot: 101,
                tipBlockHash: '',
                lastSlot: 101
            })
        );
    });

    it('scan logs and rethrows provider errors while unlocking lambdas', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockRejectedValue(new Error('scan exploded'));

        await expect(scannerModule.Internal.scan()).rejects.toThrow('scan exploded');

        expect(handlesRepo.setMetrics).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ lockLambdas: LockedLambdaReason.SCANNING, lockLambdasTimestamp: expect.any(Number) })
        );
        expect(handlesRepo.setMetrics).toHaveBeenLastCalledWith({ lockLambdas: LockedLambdaReason.UNLOCKED });
    });

    it.each(['pending', 'missing-reply'])('holds scan finalization when publication state is %s', async state => {
        // Invariant: scanner cleanup must not publish a root or unlock while a block publication may still be in flight.
        // Removing the finally gate rebuilds the root and unlocks after the injected provider failure.
        const { handlesRepo, scannerModule, store } = setup();
        handlesRepo.getMetrics
            .mockReturnValueOnce({ currentBlockHash: 'start_hash', currentSlot: 100, lockLambdas: LockedLambdaReason.UNLOCKED })
            .mockReturnValue({ currentBlockHash: 'later_hash', currentSlot: 105, lockLambdas: LockedLambdaReason.SCANNING });
        const ticket = { id: '00000000-0000-4000-8000-000000000000', start: { hash: 'a1'.repeat(32), slot: 100 },
            block: { hash: 'b2'.repeat(32), slot: 110, previousHash: 'a1'.repeat(32) }, snapshotGeneration: '' };
        store.redisClientCall('set', getApiScannerPublicationKey(), JSON.stringify(ticket));
        if (state === 'missing-reply') {
            const call = store.redisClientCall.getMockImplementation()!;
            store.redisClientCall.mockImplementation((command: string, ...args: any[]) =>
                command === 'get' && args[0] === getApiScannerPublicationKey() ? undefined : call(command, ...args));
        }
        mockedHelpers.fetchPaginatedResults.mockRejectedValue(new Error('scan exploded'));
        await expect(scannerModule.Internal.scan()).rejects.toThrow(state === 'pending' ? 'scan exploded' : 'Publication ticket read was not confirmed');
        expect(store.setMptRootHash).not.toHaveBeenCalled();
        expect(handlesRepo.setMetrics).not.toHaveBeenCalledWith({ lockLambdas: LockedLambdaReason.UNLOCKED });
        if (state === 'pending') expect(store.redisClientCall('get', getApiScannerPublicationKey())).toEqual(JSON.stringify(ticket));
    });

    it('stops the handler before post-scan work when a publication becomes unresolved', async () => {
        // Invariant: a pending ticket created during scanning prevents post-scan verification and rollback work.
        // Swallowing the finalization hold lets the caught-up path query the chain after the unsafe scan.
        const { handlesRepo, scannerModule, store } = setup();
        handlesRepo.isCaughtUp.mockReturnValue(true);
        const ticket = { id: '00000000-0000-4000-8000-000000000000', start: { hash: 'a1'.repeat(32), slot: 100 },
            block: { hash: 'b2'.repeat(32), slot: 110, previousHash: 'a1'.repeat(32) }, snapshotGeneration: '' };
        mockedHelpers.fetchPaginatedResults.mockImplementation(async () => {
            store.redisClientCall('set', getApiScannerPublicationKey(), JSON.stringify(ticket));
            throw Object.assign(new Error('terminated'), { code: 'UND_ERR_SOCKET' });
        });
        await expect(scannerModule.lambdaHandler({} as any, {} as any)).resolves.toBeUndefined();
        expect(handlesRepo.isCaughtUp).not.toHaveBeenCalled();
        expect(handlesRepo.setMetrics).not.toHaveBeenCalledWith({ lockLambdas: LockedLambdaReason.UNLOCKED });
        expect(store.redisClientCall('get', getApiScannerPublicationKey())).toEqual(JSON.stringify(ticket));
        expect(store.redisClientCall('get', getApiScannerLeaseKey())).toBeUndefined();
    });

    it('hands the fenced lease to finalization and releases only the new token', async () => {
        // Invariant: a successful finalization fence transfers the live lease to the closing owner before scanner cleanup.
        // Failing to update the owner leaves the old token live or prevents the new owner from being released.
        const { scannerModule, store } = setup();
        expect(scannerModule.Internal.acquireScannerLease('owner-a')).toBe(true);
        mockedHelpers.fetchPaginatedResults.mockRejectedValue(Object.assign(new Error('terminated'), { code: 'UND_ERR_SOCKET' }));
        let currentOwner = 'owner-a';
        await expect(scannerModule.Internal.scan(currentOwner, (owner: string) => { currentOwner = owner; })).resolves.toBe(false);
        expect(currentOwner).toBe('owner-a:finalizing');
        expect(store.redisClientCall('get', getApiScannerLeaseKey())).toBe(currentOwner);
        scannerModule.Internal.releaseScannerLease('owner-a');
        expect(store.redisClientCall('get', getApiScannerLeaseKey())).toBe(currentOwner);
        scannerModule.Internal.releaseScannerLease(currentOwner);
        expect(store.redisClientCall('get', getApiScannerLeaseKey())).toBeUndefined();
    });

    it.each(['retriable', 'fatal'])('holds finalization on a lost fence reply after a %s scan error', async kind => {
        // Invariant: an unconfirmed ownership handoff cannot rebuild the root, unlock metrics, or release the new token.
        // Treating a missing fence reply as success would perform finalization or release the unknown owner.
        const { handlesRepo, scannerModule, store } = setup();
        const call = store.redisClientCall.getMockImplementation()!;
        store.redisClientCall.mockImplementation((command: string, ...args: any[]) => {
            const result = call(command, ...args);
            if (command === 'customCommand' && args[0][1].includes("PSETEX', KEYS[1], ttl")) return undefined;
            return result;
        });
        const failure = kind === 'fatal' ? new Error('fatal scan failure') : Object.assign(new Error('terminated'), { code: 'UND_ERR_SOCKET' });
        mockedHelpers.fetchPaginatedResults.mockRejectedValue(failure);
        const result = await scannerModule.lambdaHandler({} as any, {} as any).catch((error: unknown) => error);
        if (kind === 'fatal') {
            expect(result).toBeInstanceOf(AggregateError);
            expect((result as AggregateError).errors).toEqual([failure, expect.objectContaining({ message: 'Scanner finalization fence was not confirmed' })]);
        } else expect(result).toEqual(expect.objectContaining({ message: 'Scanner finalization fence was not confirmed' }));
        expect(store.setMptRootHash).not.toHaveBeenCalled();
        expect(handlesRepo.setMetrics).not.toHaveBeenCalledWith({ lockLambdas: LockedLambdaReason.UNLOCKED });
        expect(String(store.redisClientCall('get', getApiScannerLeaseKey()))).toMatch(/:finalizing$/);
    });

    // Invariant: after every scan invocation, the persisted mpt_root_hash must
    // reflect the handle set currently in IndexNames.HANDLE. currentSlot and
    // the handle index are mutated per-block inside the scan loop, so an
    // invocation that exits via a retriable provider failure (or hits the
    // scanner deadline) must still rebuild the root before unlocking —
    // otherwise /mpt-root reports a hash from an earlier handle-set state.
    // Invariant: lease renewal and release must be compare-and-set atomic.
    // A non-atomic GET + PEXPIRE would let a stale owner extend a lease that
    // has expired and been re-acquired by another invocation (double-writer).
    // Failure mode: with non-atomic ops, heartbeat by a stale owner could
    // keep a lease alive for the new owner, letting both run concurrently.
    it('renewScannerLease refuses to extend a lease held by another owner', () => {
        const { scannerModule, store } = setup();
        scannerModule.Internal.acquireScannerLease('owner-a');
        expect(scannerModule.Internal.renewScannerLease('owner-b')).toBe(false);
        // Ensure no PEXPIRE / DEL side-effect was applied on behalf of owner-b
        const customCalls = (store.redisClientCall as jest.Mock).mock.calls.filter(([cmd]) => cmd === 'customCommand');
        expect(customCalls.length).toBeGreaterThan(0);
    });

    it('renewScannerLease succeeds only for the current owner', () => {
        const { scannerModule } = setup();
        expect(scannerModule.Internal.acquireScannerLease('owner-a')).toBe(true);
        expect(scannerModule.Internal.renewScannerLease('owner-a')).toBe(true);
    });

    it('releaseScannerLease does not delete a lease owned by someone else', () => {
        const { scannerModule } = setup();
        expect(scannerModule.Internal.acquireScannerLease('owner-a')).toBe(true);
        scannerModule.Internal.releaseScannerLease('owner-b');
        // owner-a should still be able to renew — their lease wasn't touched
        expect(scannerModule.Internal.renewScannerLease('owner-a')).toBe(true);
    });

    it('persists mpt_root_hash on retriable provider failure when currentSlot advanced', async () => {
        const { handlesRepo, scannerModule, store } = setup();
        // Simulate a scan that committed at least one block before hitting the
        // retriable error: getMetrics returns slot=100 on entry (starting) and
        // slot=105 in finally (ending). The invariant requires a rebuild.
        handlesRepo.getMetrics
            .mockReturnValueOnce({ currentBlockHash: 'start_hash', currentSlot: 100, lockLambdas: LockedLambdaReason.UNLOCKED })
            .mockReturnValue({ currentBlockHash: 'later_hash', currentSlot: 105, lockLambdas: LockedLambdaReason.SCANNING });
        store.getKeysFromIndex.mockReturnValue(['handle-a', 'handle-b']);
        const retriable: any = new Error('terminated');
        retriable.code = 'UND_ERR_SOCKET';
        mockedHelpers.fetchPaginatedResults.mockRejectedValue(retriable);

        await expect(scannerModule.Internal.scan()).resolves.toBe(false);

        expect(store.setMptRootHash).toHaveBeenCalledTimes(1);
        const persistedHash = store.setMptRootHash.mock.calls[0][0];
        expect(typeof persistedHash).toBe('string');
        expect(persistedHash).toMatch(/^[0-9a-f]{64}$/);
        expect(store.getKeysFromIndex).toHaveBeenCalledWith(IndexNames.HANDLE);
        expect(handlesRepo.setMetrics).toHaveBeenLastCalledWith({ lockLambdas: LockedLambdaReason.UNLOCKED });
    });

    it('persists mpt_root_hash on fatal rethrown error when currentSlot advanced', async () => {
        const { handlesRepo, scannerModule, store } = setup();
        handlesRepo.getMetrics
            .mockReturnValueOnce({ currentBlockHash: 'start_hash', currentSlot: 100, lockLambdas: LockedLambdaReason.UNLOCKED })
            .mockReturnValue({ currentBlockHash: 'later_hash', currentSlot: 110, lockLambdas: LockedLambdaReason.SCANNING });
        store.getKeysFromIndex.mockReturnValue(['only-handle']);
        mockedHelpers.fetchPaginatedResults.mockRejectedValue(new Error('non-retriable scan explosion'));

        await expect(scannerModule.Internal.scan()).rejects.toThrow('non-retriable scan explosion');

        expect(store.setMptRootHash).toHaveBeenCalledTimes(1);
        expect(store.setMptRootHash.mock.calls[0][0]).toMatch(/^[0-9a-f]{64}$/);
        expect(handlesRepo.setMetrics).toHaveBeenLastCalledWith({ lockLambdas: LockedLambdaReason.UNLOCKED });
    });

    it('skips mpt_root_hash rebuild when currentSlot did not advance', async () => {
        const { handlesRepo, scannerModule, store } = setup();
        // Scanner ran but processed no blocks (e.g. provider throw before any
        // block committed). currentSlot is unchanged between entry and finally.
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', currentSlot: 100, lockLambdas: LockedLambdaReason.UNLOCKED });
        store.getKeysFromIndex.mockReturnValue(['handle-a']);
        const retriable: any = new Error('terminated');
        retriable.code = 'UND_ERR_SOCKET';
        mockedHelpers.fetchPaginatedResults.mockRejectedValue(retriable);

        await expect(scannerModule.Internal.scan()).resolves.toBe(false);

        expect(store.setMptRootHash).not.toHaveBeenCalled();
        expect(handlesRepo.setMetrics).toHaveBeenLastCalledWith({ lockLambdas: LockedLambdaReason.UNLOCKED });
    });

    it('persists distinct mpt_root_hash values for distinct handle sets', async () => {
        const { handlesRepo, scannerModule, store } = setup();
        const advancingSlotMock = () => {
            handlesRepo.getMetrics
                .mockReturnValueOnce({ currentBlockHash: 'start_hash', currentSlot: 100, lockLambdas: LockedLambdaReason.UNLOCKED })
                .mockReturnValue({ currentBlockHash: 'later_hash', currentSlot: 101, lockLambdas: LockedLambdaReason.SCANNING });
        };
        mockedHelpers.fetchPaginatedResults.mockRejectedValue(new Error('boom'));

        advancingSlotMock();
        store.getKeysFromIndex.mockReturnValue(['alpha']);
        await expect(scannerModule.Internal.scan()).rejects.toThrow('boom');
        const firstHash = store.setMptRootHash.mock.calls[0][0];

        store.setMptRootHash.mockClear();
        handlesRepo.getMetrics.mockReset();
        advancingSlotMock();
        store.getKeysFromIndex.mockReturnValue(['alpha', 'beta']);
        await expect(scannerModule.Internal.scan()).rejects.toThrow('boom');
        const secondHash = store.setMptRootHash.mock.calls[0][0];

        expect(firstHash).toMatch(/^[0-9a-f]{64}$/);
        expect(secondHash).toMatch(/^[0-9a-f]{64}$/);
        expect(firstHash).not.toEqual(secondHash);
    });

    it('retries tx_info on UND_ERR_SOCKET terminated errors and logs troubleshooting curl context', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'block_newer', slot: 101, confirmations: 5 }] as never);

        let txInfoAttempts = 0;
        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs') return [{ tx_hash: 'tx_a' }, { tx_hash: 'tx_b' }] as never;
            if (path === 'tx_info') {
                txInfoAttempts++;
                if (txInfoAttempts === 1) {
                    const error: any = new Error('terminated');
                    error.cause = { code: 'UND_ERR_SOCKET', message: 'other side closed' };
                    throw error;
                }
                const parsedBody = JSON.parse(body ?? '{}');
                return (parsedBody._tx_hashes ?? []).map((txHash: string) => ({ tx_hash: txHash, block_hash: 'block_newer', valid_contract: true, inputs: [] })) as never;
            }
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);

        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();
            const txInfoCalls = mockedHelpers.fetchKoios.mock.calls.filter((call) => call[0] === 'tx_info');
            expect(txInfoCalls).toHaveLength(2);
            const logEntries = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls].map(([entry]) => `${entry}`);
            expect(
                logEntries.some((entry) => entry.includes('scannerLambda.koiosTxInfo.requestFailed'))
            ).toBe(true);
            expect(logEntries.some((entry) => entry.includes('UND_ERR_SOCKET'))).toBe(true);
            expect(logEntries.some((entry) => entry.includes('curl -v --http1.1'))).toBe(true);
        } finally {
            logSpy.mockRestore();
            warnSpy.mockRestore();
            errorSpy.mockRestore();
        }
    });

    it('retries tx_info on Koios PGRST003 pool timeout response objects', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'block_newer', slot: 101, confirmations: 5 }] as never);

        let txInfoAttempts = 0;
        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs') return [{ tx_hash: 'tx_a' }] as never;
            if (path === 'tx_info') {
                txInfoAttempts++;
                if (txInfoAttempts === 1) {
                    return {
                        code: 'PGRST003',
                        details: null,
                        hint: null,
                        message: 'Timed out acquiring connection from connection pool.'
                    } as never;
                }
                const parsedBody = JSON.parse(body ?? '{}');
                return (parsedBody._tx_hashes ?? []).map((txHash: string) => ({ tx_hash: txHash, block_hash: 'block_newer', valid_contract: true, inputs: [] })) as never;
            }
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);

        await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();

        const txInfoCalls = mockedHelpers.fetchKoios.mock.calls.filter((call) => call[0] === 'tx_info');
        expect(txInfoCalls).toHaveLength(2);
    });

    it('retries tx_info on 429 response errors from Koios', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'block_newer', slot: 101, confirmations: 5 }] as never);

        let txInfoAttempts = 0;
        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs') return [{ tx_hash: 'tx_a' }] as never;
            if (path === 'tx_info') {
                txInfoAttempts++;
                if (txInfoAttempts === 1) {
                    const error: any = new Error('Koios tx_info request failed: 429 Too Many Requests');
                    error.status = 429;
                    error.statusText = 'Too Many Requests';
                    error.responseText = '<html><body><h1>429 Too Many Requests</h1></body></html>';
                    throw error;
                }
                const parsedBody = JSON.parse(body ?? '{}');
                return (parsedBody._tx_hashes ?? []).map((txHash: string) => ({ tx_hash: txHash, block_hash: 'block_newer', valid_contract: true, inputs: [] })) as never;
            }
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);

        await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();

        const txInfoCalls = mockedHelpers.fetchKoios.mock.calls.filter((call) => call[0] === 'tx_info');
        expect(txInfoCalls).toHaveLength(2);
    });

    it('retries block_txs on 429 response errors from Koios with backoff delay', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'block_newer', slot: 101, confirmations: 5 }] as never);

        let blockTxAttempts = 0;
        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs') {
                blockTxAttempts++;
                if (blockTxAttempts === 1) {
                    const error: any = new Error('Koios block_txs request failed: 429 Too Many Requests');
                    error.status = 429;
                    error.statusText = 'Too Many Requests';
                    error.responseText = '<html><body><h1>429 Too Many Requests</h1></body></html>';
                    throw error;
                }
                return [{ tx_hash: 'tx_a' }] as never;
            }
            if (path === 'tx_info') {
                const parsedBody = JSON.parse(body ?? '{}');
                return (parsedBody._tx_hashes ?? []).map((txHash: string) => ({ tx_hash: txHash, block_hash: 'block_newer', valid_contract: true, inputs: [] })) as never;
            }
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);

        const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
        let hasBlockTxBackoffDelay = false;
        try {
            await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();
            hasBlockTxBackoffDelay = setTimeoutSpy.mock.calls.some((call) => Number(call[1]) >= 500);
        } finally {
            setTimeoutSpy.mockRestore();
        }

        const blockTxCalls = mockedHelpers.fetchKoios.mock.calls.filter((call) => call[0] === 'block_txs');
        expect(blockTxCalls).toHaveLength(2);
        expect(hasBlockTxBackoffDelay).toBe(true);
    });

    it('splits block_txs batches after retries are exhausted and continues scanning', async () => {
        const { handlesRepo, scannerModule } = setup();
        const blocks = Array.from({ length: 20 }, (_, index) => ({
            hash: `${'e'.repeat(56)}${index.toString().padStart(8, '0')}`,
            slot: 101 + index,
            confirmations: 5
        }));
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue(blocks as never);

        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs') {
                const parsedBody = JSON.parse(body ?? '{}');
                const blockHashes: string[] = parsedBody._block_hashes ?? [];
                if (blockHashes.length > 1) {
                    const error: any = new Error('Koios block_txs request failed: 429 Too Many Requests');
                    error.status = 429;
                    throw error;
                }
                return [{ tx_hash: `tx_${blockHashes[0]?.slice(-8) ?? '0'}` }] as never;
            }
            if (path === 'tx_info') {
                const parsedBody = JSON.parse(body ?? '{}');
                return (parsedBody._tx_hashes ?? []).map((txHash: string) => ({ tx_hash: txHash, block_hash: 'block_newer', valid_contract: true, inputs: [] })) as never;
            }
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);

        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        const setTimeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation(((callback: TimerHandler) => {
            (callback as CallableFunction)();
            return 0 as any;
        }) as any);
        try {
            await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();
            const blockTxCalls = mockedHelpers.fetchKoios.mock.calls.filter((call) => call[0] === 'block_txs');
            expect(blockTxCalls.length).toBeGreaterThan(4);
            expect(logSpy.mock.calls.some(([entry]) => `${entry}`.includes('scannerLambda.koiosBlockTxs.splitBatch'))).toBe(true);
        } finally {
            setTimeoutSpy.mockRestore();
            logSpy.mockRestore();
        }
    });

    it('returns success and falls back to Blockfrost when scan block_txs remains throttled with 429', async () => {
        const { scannerModule, store } = setup();
        mockedHelpers.fetchPaginatedResults.mockImplementation(async (path: string) => (/^blocks\/\d+\/next$/.test(path) ? [] : [{ hash: 'block_newer', slot: 101, confirmations: 5 }]) as never);
        store.getValuesFromOrderedSet.mockReturnValue([]);

        mockedHelpers.fetchKoios.mockImplementation(async (path: string) => {
            if (path === 'block_txs') {
                const error: any = new Error('Koios block_txs request failed: 429 Too Many Requests');
                error.status = 429;
                error.statusText = 'Too Many Requests';
                throw error;
            }
            return [] as never;
        });

        const setTimeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation(((callback: TimerHandler) => {
            (callback as CallableFunction)();
            return 0 as any;
        }) as any);
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        let logEntries: string[] = [];

        try {
            await expect(scannerModule.lambdaHandler({} as any, {} as any)).resolves.toEqual({
                isBase64Encoded: false,
                statusCode: 200,
                body: ''
            });
            logEntries = [...logSpy.mock.calls, ...warnSpy.mock.calls].map(([entry]) => `${entry}`);
        } finally {
            setTimeoutSpy.mockRestore();
            logSpy.mockRestore();
            warnSpy.mockRestore();
            errorSpy.mockRestore();
        }

        expect(mockedHelpers.fetchBlockfrostTxHashes).toHaveBeenCalledWith(['block_newer'], { minIntervalMs: 0, beforeStart: expect.any(Function) });
        expect(logEntries.some((entry) => entry.includes('fallbackToBlockfrost'))).toBe(true);
    });

    it('returns success when scan block_txs repeatedly times out by falling back to Blockfrost', async () => {
        const { scannerModule, store } = setup();
        mockedHelpers.fetchPaginatedResults.mockImplementation(async (path: string) => (/^blocks\/\d+\/next$/.test(path) ? [] : [{ hash: 'block_newer', slot: 101, confirmations: 5 }]) as never);
        store.getValuesFromOrderedSet.mockReturnValue([]);

        mockedHelpers.fetchKoios.mockImplementation(async (path: string) => {
            if (path === 'block_txs') {
                throw new Error('The operation was aborted due to timeout');
            }
            return [] as never;
        });

        const setTimeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation(((callback: TimerHandler) => {
            (callback as CallableFunction)();
            return 0 as any;
        }) as any);
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

        try {
            await expect(scannerModule.lambdaHandler({} as any, {} as any)).resolves.toEqual({
                isBase64Encoded: false,
                statusCode: 200,
                body: ''
            });
        } finally {
            setTimeoutSpy.mockRestore();
            logSpy.mockRestore();
            warnSpy.mockRestore();
            errorSpy.mockRestore();
        }

        expect(mockedHelpers.fetchBlockfrostTxHashes).toHaveBeenCalledWith(['block_newer'], { minIntervalMs: 0, beforeStart: expect.any(Function) });
    });

    it('checkRollback logs and suppresses retriable upstream errors', async () => {
        // Validates: a retriable upstream error (503) thrown during processRollback's
        // canonical-blocks fetch is caught by checkRollback, logged as
        // `scannerLambda.rollbackRetriable`, and the lock is released — the next
        // invocation will retry naturally instead of crashing the lambda.
        // Failure mode caught: a missing catch path would propagate the error,
        // leaving `lockLambdas: ROLLBACK` set and stalling the scanner indefinitely.
        const { handlesRepo, scannerModule, store } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentSlot: 130, lockLambdas: LockedLambdaReason.UNLOCKED });
        store.getValuesFromOrderedSet.mockReturnValue(['utxo#0']);

        // Let getLatestChainTip succeed so we reach the canonical-blocks fetch where
        // we inject the error.
        mockedHelpers.blockfrostApiCall.mockImplementation(async (endpoint: string) => {
            if (endpoint === 'blocks/latest') return { ok: true, json: async () => ({ slot: 130, height: 5000, hash: 'tip_hash' }) } as any;
            return { ok: true, json: async () => ({}) } as any;
        });
        mockedHelpers.fetchPaginatedResults.mockImplementation(async () => {
            const error: any = new Error('blocks/N/next request failed: 503 Service Unavailable');
            error.status = 503;
            error.statusText = 'Service Unavailable';
            throw error;
        });

        const setTimeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation(((callback: TimerHandler) => {
            (callback as CallableFunction)();
            return 0 as any;
        }) as any);
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        let logEntries: string[] = [];
        try {
            await expect(scannerModule.Internal.checkRollback()).resolves.toBeUndefined();
            logEntries = logSpy.mock.calls.map(([entry]) => `${entry}`);
        } finally {
            setTimeoutSpy.mockRestore();
            logSpy.mockRestore();
        }

        expect(handlesRepo.setMetrics).toHaveBeenLastCalledWith({ lockLambdas: LockedLambdaReason.UNLOCKED });
        expect(logEntries.some((entry) => entry.includes('scannerLambda.rollbackRetriable'))).toBe(true);
    });

    it('paces tx_info requests to stay under 6 requests per second and uses smaller soft body batching', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'block_newer', slot: 101, confirmations: 5 }] as never);

        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs') {
                return Array.from({ length: 140 }, (_, index) => ({
                    tx_hash: `${'a'.repeat(56)}${index.toString().padStart(8, '0')}`
                })) as never;
            }
            if (path === 'tx_info') {
                const parsedBody = JSON.parse(body ?? '{}');
                return (parsedBody._tx_hashes ?? []).map((txHash: string) => ({ tx_hash: txHash, block_hash: 'block_newer', valid_contract: true, inputs: [] })) as never;
            }
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);

        const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
        await scannerModule.Internal.scan();
        const pacingCalls = setTimeoutSpy.mock.calls
            .map((call) => Number(call[1]))
            .filter((delay) => Number.isFinite(delay) && delay > 0 && delay < 1_000);
        setTimeoutSpy.mockRestore();
        expect(pacingCalls.some((delay) => delay >= 160)).toBe(true);
        const txInfoCalls = mockedHelpers.fetchKoios.mock.calls.filter((call) => call[0] === 'tx_info');
        expect(txInfoCalls.length).toBeGreaterThanOrEqual(4);
        expect(txInfoCalls.every(([, , body]) => {
            const parsedBody = JSON.parse(`${body ?? '{}'}`);
            return (parsedBody._tx_hashes ?? []).length <= 35
                && parsedBody._scripts === true
                && parsedBody._bytecode === true;
        })).toBe(true);
    });

    it('batches block_txs with the smaller soft body limit', async () => {
        const { handlesRepo, scannerModule } = setup();
        const blocks = Array.from({ length: 55 }, (_, index) => ({
            hash: `${'b'.repeat(56)}${index.toString().padStart(8, '0')}`,
            slot: 101 + index,
            confirmations: 5
        }));
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue(blocks as never);

        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs') {
                const parsedBody = JSON.parse(body ?? '{}');
                return (parsedBody._block_hashes ?? []).map((blockHash: string) => ({ tx_hash: `tx_${blockHash.slice(-8)}` })) as never;
            }
            if (path === 'tx_info') {
                const parsedBody = JSON.parse(body ?? '{}');
                return (parsedBody._tx_hashes ?? []).map((txHash: string) => ({ tx_hash: txHash, block_hash: 'none', valid_contract: true, inputs: [] })) as never;
            }
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);

        await scannerModule.Internal.scan();

        const blockTxCalls = mockedHelpers.fetchKoios.mock.calls.filter((call) => call[0] === 'block_txs');
        expect(blockTxCalls.length).toBeGreaterThanOrEqual(2);
    });

    it('processes scanner backlog in bounded block chunks per invocation', async () => {
        const { handlesRepo, scannerModule } = setup();
        const blocks = Array.from({ length: 900 }, (_, index) => ({
            hash: `${'f'.repeat(56)}${index.toString().padStart(8, '0')}`,
            slot: 10_000 + index,
            confirmations: 1_000 - index
        }));
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue(blocks as never);

        const seenBlockHashes: string[] = [];
        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs') {
                const parsedBody = JSON.parse(body ?? '{}');
                seenBlockHashes.push(...(parsedBody._block_hashes ?? []));
                return [] as never;
            }
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);

        await scannerModule.Internal.scan();

        expect(seenBlockHashes.length).toBeGreaterThan(0);
        expect(new Set(seenBlockHashes).size).toBeLessThan(blocks.length);
        expect(seenBlockHashes).toContain(blocks[0].hash);
        expect(seenBlockHashes).not.toContain(blocks[blocks.length - 1].hash);
    });

    it('pauses scan when the hard deadline is reached and resumes next invocation', async () => {
        const { handlesRepo, scannerModule } = setup();
        const blocks = Array.from({ length: 90 }, (_, index) => ({
            hash: `${'d'.repeat(56)}${index.toString().padStart(8, '0')}`,
            slot: 20_000 + index,
            confirmations: 100 - index
        }));
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue(blocks as never);

        // Simulate deadline exceeded after first chunk processes
        let deadlineExceeded = false;
        const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => 1_000_000 + (deadlineExceeded ? 720_001 : 0));
        const seenBlockHashes: string[] = [];
        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs') {
                const parsedBody = JSON.parse(body ?? '{}');
                seenBlockHashes.push(...(parsedBody._block_hashes ?? []));
                deadlineExceeded = true;
                return [] as never;
            }
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);

        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            await scannerModule.Internal.scan();
        } finally {
            nowSpy.mockRestore();
            logSpy.mockRestore();
            warnSpy.mockRestore();
        }

        expect(seenBlockHashes.length).toBeGreaterThan(0);
        expect(new Set(seenBlockHashes).size).toBeLessThan(blocks.length);
    });

    it('falls back to Blockfrost immediately after a non-retriable block_txs failure', async () => {
        const { handlesRepo, scannerModule } = setup();
        const blocks = Array.from({ length: 80 }, (_, index) => ({
            hash: `${'c'.repeat(56)}${index.toString().padStart(8, '0')}`,
            slot: 101 + index,
            confirmations: 5
        }));
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue(blocks as never);

        let blockTxAttempts = 0;
        mockedHelpers.fetchKoios.mockImplementation(async (path: string) => {
            if (path === 'block_txs') {
                blockTxAttempts++;
                const error: any = new Error('Koios block_txs request failed: 400 Bad Request');
                error.status = 400;
                throw error;
            }
            return [] as never;
        });

        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();
        } finally {
            logSpy.mockRestore();
            warnSpy.mockRestore();
        }

        // 80 blocks / 30 per chunk = 3 chunks, each making 1 Koios attempt before fallback
        expect(blockTxAttempts).toBe(3);
        expect(mockedHelpers.fetchBlockfrostTxHashes).toHaveBeenCalled();
    });

    it('falls back to Blockfrost immediately after a non-retriable tx_info failure', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'block_newer', slot: 101, confirmations: 5 }] as never);

        mockedHelpers.fetchKoios.mockImplementation(async (path: string) => {
            if (path === 'block_txs') {
                return Array.from({ length: 100 }, (_, index) => ({ tx_hash: `${'d'.repeat(56)}${index.toString().padStart(8, '0')}` })) as never;
            }
            if (path === 'tx_info') {
                const error: any = new Error('Koios tx_info request failed: 400 Bad Request');
                error.status = 400;
                throw error;
            }
            return [] as never;
        });

        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();
        } finally {
            logSpy.mockRestore();
            warnSpy.mockRestore();
        }

        const txInfoCalls = mockedHelpers.fetchKoios.mock.calls.filter((call) => call[0] === 'tx_info');
        expect(txInfoCalls).toHaveLength(1);
        expect(mockedHelpers.fetchBlockfrostTxInfo).toHaveBeenCalled();
    });

    it('retries asset_utxos on 429 response errors from Koios during rollback reconciliation', async () => {
        const { handlesRepo, pipelineResponses, scannerModule, store } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentSlot: 300, lockLambdas: LockedLambdaReason.UNLOCKED });
        store.getValuesFromOrderedSet.mockReturnValue(['u1']);
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'provider_a', slot: 200 }] as never);

        const providerUtxo = buildUtxo({ id: 'u1', slot: 200, blockHash: 'provider_a', assetName: 'asset-a' });
        pipelineResponses.push(
            // Orphan u1 (stored at 'api_a' but canonical is 'provider_a') so the asset_utxos
            // path is reached — otherwise the new delta-based rollback check short-circuits.
            [buildUtxo({ id: 'u1', slot: 200, blockHash: 'api_a', assetName: 'asset-a' })],
            [{ name: 'asset-a', policy: 'policy-a', hex: 'asset-a', resolved_addresses: { ada: knownAddress } }]
        );

        let assetUtxoAttempts = 0;
        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs') return [{ tx_hash: 'provider_tx_1' }] as never;
            if (path === 'asset_utxos') {
                assetUtxoAttempts++;
                if (assetUtxoAttempts === 1) {
                    const error: any = new Error('Koios asset_utxos request failed: 429 Too Many Requests');
                    error.status = 429;
                    error.statusText = 'Too Many Requests';
                    throw error;
                }
                return [{ tx_hash: 'latest_tx_1' }] as never;
            }
            if (path === 'tx_info' && body?.includes('provider_tx_1')) return [{ source: 'provider' }] as never;
            if (path === 'tx_info' && body?.includes('latest_tx_1')) return [{ source: 'latest' }] as never;
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockImplementation((txs: any[]) => {
            if (txs?.[0]?.source === 'provider') return [providerUtxo] as never;
            if (txs?.[0]?.source === 'latest') return [providerUtxo] as never;
            return [] as never;
        });

        const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
        let hasAssetUtxoBackoffDelay = false;
        try {
            await scannerModule.Internal.checkRollback();
            hasAssetUtxoBackoffDelay = setTimeoutSpy.mock.calls.some((call) => Number(call[1]) >= 500);
        } finally {
            setTimeoutSpy.mockRestore();
        }

        expect(assetUtxoAttempts).toBe(2);
        expect(hasAssetUtxoBackoffDelay).toBe(true);
    });

    it('splits tx_info batches after retries are exhausted and continues scanning', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'block_newer', slot: 101, confirmations: 5 }] as never);

        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs') return [{ tx_hash: 'tx_a' }, { tx_hash: 'tx_b' }, { tx_hash: 'tx_c' }, { tx_hash: 'tx_d' }] as never;
            if (path === 'tx_info') {
                const parsedBody = JSON.parse(body ?? '{}');
                const txHashes = parsedBody._tx_hashes ?? [];
                if (txHashes.length === 4) {
                    throw new Error('Payload too large, body length was 5305. Please ensure your request body size is below 5120 bytes');
                }
                return txHashes.map((txHash: string) => ({ tx_hash: txHash, block_hash: 'block_newer', valid_contract: true, inputs: [] })) as never;
            }
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);

        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();
            const txInfoCalls = mockedHelpers.fetchKoios.mock.calls.filter((call) => call[0] === 'tx_info');
            expect(txInfoCalls.length).toBeGreaterThanOrEqual(5);
            expect(
                [...logSpy.mock.calls, ...warnSpy.mock.calls].some(([entry]) => `${entry}`.includes('"event": "scannerLambda.koiosTxInfo.splitBatch"'))
            ).toBe(true);
        } finally {
            logSpy.mockRestore();
            warnSpy.mockRestore();
        }
    }, 30_000);

    it('scan ignores missing burn handles (idempotent burn replay)', async () => {
        const { handlesRepo, pipelineResponses, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });

        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'block_newer', slot: 101, confirmations: 5 }] as never);
        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs' && body?.includes('block_newer')) return [{ tx_hash: 'tx_newer' }] as never;
            if (path === 'tx_info' && body?.includes('tx_newer')) return [{ marker: 'block_newer', valid_contract: true, inputs: [] }] as never;
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockImplementation((txs: any[]) => {
            if (txs?.[0]?.marker === 'block_newer') {
                const utxo = buildUtxo({ id: 'scan_newer#0', slot: 101, blockHash: 'block_newer', assetName: 'asset-a' });
                utxo.burn = [[policy, ['burn-hex']]];
                return [utxo] as never;
            }
            return [] as never;
        });

        pipelineResponses.push([undefined], []);

        await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();
        expect(handlesRepo.removeHandle).not.toHaveBeenCalled();
    });

    it.each([
        { reason: LockedLambdaReason.SCANNING, ageMs: 11 * 60 * 1000 },
        { reason: LockedLambdaReason.ROLLBACK, ageMs: 11 * 60 * 1000 },
        { reason: LockedLambdaReason.REINDEX, ageMs: 11 * 60 * 1000 },
        { reason: 'SNAPSHOT' as LockedLambdaReason, ageMs: 11 * 60 * 1000 }
    ])('recovers stale lambda lock: $reason', async ({ reason, ageMs }) => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({
            lockLambdas: reason,
            lockLambdasTimestamp: Date.now() - ageMs,
            currentSlot: 100,
            currentBlockHash: 'start_hash',
            indexSchemaVersion: 1
        });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([] as never);

        await scannerModule.lambdaHandler({} as any, {} as any);
        expect(handlesRepo.setMetrics).toHaveBeenCalledWith({ lockLambdas: LockedLambdaReason.UNLOCKED });
    });

    it('does not recover snapshot lock before 10 minutes', async () => {
        // Feature: snapshot locks should only be treated as stale after the same 10-minute window named in the alert message.
        // Failure mode: a shorter timeout would unlock an in-progress snapshot and emit a misleading stale-lock notification.
        // Negative control: increasing the age below to 11 minutes would make the stale-lock recovery assertion valid instead.
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({
            lockLambdas: 'SNAPSHOT' as LockedLambdaReason,
            lockLambdasTimestamp: Date.now() - 9 * 60 * 1000,
            currentSlot: 100,
            currentBlockHash: 'start_hash',
            indexSchemaVersion: 1
        });

        await expect(scannerModule.lambdaHandler({} as any, {} as any)).resolves.toBeUndefined();

        expect(handlesRepo.setMetrics).not.toHaveBeenCalledWith({ lockLambdas: LockedLambdaReason.UNLOCKED });
        expect(mockedHelpers.fetchPaginatedResults).not.toHaveBeenCalled();
    });

    it('refreshes UTxOs before scan when stored UTxO schema version is behind', async () => {
        const { handlesRepo, scannerModule, store } = setup();
        store.getUTxOSchemaVersion.mockReturnValue(2);
        handlesRepo.getMetrics.mockReturnValue({
            lockLambdas: LockedLambdaReason.UNLOCKED,
            indexSchemaVersion: 1,
            utxoSchemaVersion: 1,
            currentBlockHash: 'start_hash',
            currentSlot: 100,
            lastMaxRollbackCheck: Date.now()
        });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([] as never);

        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            await scannerModule.lambdaHandler({} as any, {} as any);
            expect(warnSpy.mock.calls.some(([entry]) => `${entry}`.includes('scannerLambda.repopulateUTxOs'))).toBe(true);
        } finally {
            warnSpy.mockRestore();
        }

        expect(handlesRepo.getStartingPoint).toHaveBeenCalledWith(
            expect.objectContaining({
                [UTxOFunctionName.ADD_UTXO]: expect.any(Function),
                [UTxOFunctionName.UPDATE_HANDLE_INDEXES]: expect.any(Function)
            }),
            false
        );
    });

    it('lambdaHandler runs reindex path and exits before scan when schema is behind', async () => {
        const { handlesRepo, scannerModule, store } = setup();
        store.getIndexSchemaVersion.mockReturnValue(3);
        handlesRepo.getMetrics.mockReturnValue({
            lockLambdas: LockedLambdaReason.UNLOCKED,
            indexSchemaVersion: 1,
            currentBlockHash: 'head',
            currentSlot: 10
        });

        await expect(scannerModule.lambdaHandler({} as any, {} as any)).resolves.toBeUndefined();

        expect(store.repopulateIndexesFromUTxOs).toHaveBeenCalledTimes(1);
        expect(mockedHelpers.fetchPaginatedResults).not.toHaveBeenCalled();
    });

    it('lambdaHandler skips execution when scanner lease is already held', async () => {
        const { handlesRepo, scannerModule, store } = setup();
        store.redisClientCall.mockImplementationOnce(() => null);

        await expect(scannerModule.lambdaHandler({} as any, {} as any)).resolves.toBeUndefined();

        expect(store.initialize).toHaveBeenCalledTimes(1);
        expect(handlesRepo.initialize).not.toHaveBeenCalled();
        expect(mockedHelpers.fetchPaginatedResults).not.toHaveBeenCalled();
    });

    it('lambdaHandler runs index reindex when reindex recovery flag is present', async () => {
        const { handlesRepo, scannerModule, store } = setup();
        store.redisClientCall('set', getApiScannerRecoveryKey(), 'reindex');
        handlesRepo.getMetrics.mockReturnValue({
            lockLambdas: LockedLambdaReason.UNLOCKED,
            indexSchemaVersion: 1,
            currentBlockHash: 'start_hash',
            currentSlot: 100
        });

        await expect(scannerModule.lambdaHandler({} as any, {} as any)).resolves.toBeUndefined();

        expect(store.repopulateIndexesFromUTxOs).toHaveBeenCalledTimes(1);
        expect(handlesRepo.getStartingPoint).not.toHaveBeenCalled();
        expect(store.redisClientCall('get', getApiScannerRecoveryKey())).toBeUndefined();
        expect(mockedHelpers.fetchPaginatedResults).not.toHaveBeenCalled();
    });

    it.each(['distinct', 'duplicate-details', 'duplicate-listing', 'duplicate-replacement', 'foreign-listing', 'overcount-listing', 'unexpected-details', 'wrong-block', 'fallback-wrong-block'])('lambdaHandler handles %s provider rows without replaying a transaction', async scenario => {
        // Invariant: duplicate or unrequested provider rows cannot apply incorrect effects or advance the block cursor.
        // Removing the relevant guard lets that malformed response reach the scan effects path.
        const { handlesRepo, scannerModule, store } = setup();
        handlesRepo.getMetrics.mockReturnValue({ lockLambdas: LockedLambdaReason.UNLOCKED, indexSchemaVersion: 1,
            currentBlockHash: 'start_hash', currentSlot: 100, lastSlot: 100, lastMaxRollbackCheck: Date.now() });
        mockedHelpers.fetchPaginatedResults.mockResolvedValueOnce([{ hash: 'next_block', slot: 110, confirmations: 1, tx_count: scenario === 'foreign-listing' || scenario === 'overcount-listing' ? 1 : 2 }] as never)
            .mockResolvedValue([] as never);
        mockedHelpers.blockfrostApiCall.mockResolvedValue({ ok: true, json: async () => ({ hash: 'tip', slot: 110, height: 5000 }) } as never);
        const first = { tx_hash: 'tx_first', block_hash: 'next_block', valid_contract: true, inputs: [], outputs: [], assets_minted: [] };
        const second = { ...first, tx_hash: 'tx_second' };
        mockedHelpers.fetchBlockfrostTxHashes.mockResolvedValue([{ block_hash: 'next_block', tx_hash: 'tx_first' },
            { block_hash: 'next_block', tx_hash: 'tx_first' }] as never);
        if (scenario === 'fallback-wrong-block') mockedHelpers.fetchBlockfrostTxInfo.mockResolvedValue({ ...second, block_hash: 'foreign_block' } as never);
        mockedHelpers.fetchKoios.mockImplementation(async path => {
            if (path === 'block_txs') return (scenario === 'duplicate-replacement'
                ? [{ block_hash: 'next_block', tx_hash: 'tx_first' }]
                : [{ block_hash: 'next_block', tx_hash: 'tx_first' },
                    { block_hash: scenario === 'foreign-listing' ? 'foreign_block' : 'next_block', tx_hash: scenario === 'duplicate-listing' ? 'tx_first' : 'tx_second' }]) as never;
            if (path === 'tx_info') return (scenario === 'fallback-wrong-block' ? [first] : [first,
                scenario === 'duplicate-details' ? first : scenario === 'unexpected-details' ? { ...second, tx_hash: 'tx_foreign' } :
                    scenario === 'wrong-block' ? { ...second, block_hash: 'foreign_block' } : second]) as never;
            return [] as never;
        });
        await scannerModule.lambdaHandler({} as any, {} as any);
        if (scenario !== 'distinct') {
            expect(store.recordScannedBlock).not.toHaveBeenCalled();
            expect(handlesRepo.setMetrics.mock.calls.some(([metrics]: [Record<string, unknown>]) => 'currentBlockHash' in metrics || 'currentSlot' in metrics)).toBe(false);
            expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).not.toHaveBeenCalled();
            if (scenario === 'fallback-wrong-block') expect(mockedHelpers.fetchBlockfrostTxInfo).toHaveBeenCalledWith('tx_second', expect.anything());
            else expect(mockedHelpers.fetchBlockfrostTxInfo).not.toHaveBeenCalled();
            if (scenario === 'duplicate-listing' || scenario === 'duplicate-replacement' || scenario === 'foreign-listing' || scenario === 'overcount-listing') {
                expect(mockedHelpers.fetchKoios.mock.calls.some(([path]) => path === 'tx_info')).toBe(false);
                if (scenario === 'duplicate-replacement') expect(mockedHelpers.fetchBlockfrostTxHashes).toHaveBeenCalledTimes(1);
            }
        } else {
            expect(store.recordScannedBlock).toHaveBeenCalledWith(110, 'next_block');
            expect(handlesRepo.setMetrics).toHaveBeenCalledWith(expect.objectContaining({ currentBlockHash: 'next_block', currentSlot: 110 }));
            expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).toHaveBeenCalledTimes(1);
        }
    });

    it('lambdaHandler runs scan+rollback and returns success payload when unlocked', async () => {
        const { handlesRepo, scannerModule, store } = setup();
        store.getIndexSchemaVersion.mockReturnValue(1);
        handlesRepo.getMetrics.mockReturnValue({
            lockLambdas: LockedLambdaReason.UNLOCKED,
            indexSchemaVersion: 1,
            currentBlockHash: 'start_hash',
            currentSlot: 100,
            lastMaxRollbackCheck: Date.now()
        });
        mockedHelpers.fetchPaginatedResults
            .mockResolvedValueOnce([] as never)
            .mockResolvedValueOnce([] as never);

        const result = await scannerModule.lambdaHandler({} as any, {} as any);

        expect(result).toEqual({ isBase64Encoded: false, statusCode: 200, body: '' });
        expect(mockedHelpers.fetchPaginatedResults).toHaveBeenNthCalledWith(1, 'blocks/start_hash/next', 721, { minIntervalMs: 0, beforeStart: expect.any(Function) });
        expect(mockedHelpers.fetchPaginatedResults).toHaveBeenNthCalledWith(2, 'blocks/4980/next', Infinity, { minIntervalMs: 0, beforeStart: expect.any(Function) });
    });

    it('lambdaHandler rejects function-url reindex shortcut requests without whitelisted api-key', async () => {
        const { scannerModule, store } = setup({ whitelistedApiKeys: 'allowed-a,allowed-b' });
        const functionUrlEvent = {
            requestContext: { http: { method: 'POST', path: '/' } },
            queryStringParameters: { reindex: 'true' },
            headers: { 'api-key': 'not-allowed' }
        } as any;

        const result = await scannerModule.lambdaHandler(functionUrlEvent, {} as any);

        expect(result).toEqual(
            expect.objectContaining({
                statusCode: 401,
                body: JSON.stringify({ message: 'Unauthorized' })
            })
        );
        expect(store.repopulateIndexesFromUTxOs).not.toHaveBeenCalled();
        expect(mockedHelpers.fetchPaginatedResults).not.toHaveBeenCalled();
    });

    // Characterization: with heavy imports enabled, the authorized shortcut reaches reindex
    // even if metrics reports a snapshot lock; an exclusive lock gate would hold that case.
    it.each([LockedLambdaReason.UNLOCKED, 'SNAPSHOT' as LockedLambdaReason])(
        'lambdaHandler runs authorized reindex shortcut with metrics lock %s', async (lockLambdas) => {
        const { handlesRepo, scannerModule, store } = setup({ whitelistedApiKeys: 'allowed-a,allowed-b' });
        handlesRepo.getMetrics.mockReturnValue({
            lockLambdas,
            indexSchemaVersion: 1,
            currentBlockHash: 'start_hash',
            currentSlot: 100
        });
        const functionUrlEvent = {
            requestContext: { http: { method: 'POST', path: '/reindex' } },
            headers: { 'api-key': 'allowed-b' }
        } as any;

        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        let result: any;

        try {
            result = await scannerModule.lambdaHandler(functionUrlEvent, {} as any);
        } finally {
            expect(
                errorSpy.mock.calls.some(([entry]) =>
                    `${entry}`.includes('"event": "scannerLambda.reindexShortcut"')
                    && `${entry}`.includes('NOTIFY')
                )
            ).toBe(true);
            errorSpy.mockRestore();
        }

        expect(result).toEqual(
            expect.objectContaining({
                statusCode: 200,
                body: JSON.stringify({ message: 'Reindex complete' })
            })
        );
        expect(store.repopulateIndexesFromUTxOs).toHaveBeenCalledTimes(1);
        expect(handlesRepo.setMetrics.mock.calls.map(([metrics]) => metrics.lockLambdas).filter(Boolean)).toEqual([LockedLambdaReason.REINDEX]);
        expect(handlesRepo.setMetrics).toHaveBeenLastCalledWith({ lockLambdas: LockedLambdaReason.UNLOCKED });
        expect(mockedHelpers.fetchPaginatedResults).not.toHaveBeenCalled();
    });

    // Characterization of a separate entry point: sideload's scanner lease does not
    // check snapshot's metrics lock. An exclusive shared fence would hold that case.
    it.each(['unlocked', 'snapshot', 'scanner-lease-held'])(
        'characterizes forced sideload reindex with %s', async state => {
        const { handlesRepo, scannerModule, store } = setup();
        handlesRepo.getMetrics.mockReturnValue({
            lockLambdas: state === 'snapshot' ? 'SNAPSHOT' : LockedLambdaReason.UNLOCKED,
            indexSchemaVersion: 1,
            utxoSchemaVersion: 1,
            currentBlockHash: 'start_hash',
            currentSlot: 100
        });
        if (state === 'scanner-lease-held') scannerModule.Internal.acquireScannerLease('existing-owner');

        if (state === 'scanner-lease-held') {
            await expect(scannerModule.runSideload('reindex')).rejects.toThrow('Scanner lease is held');
            expect(store.repopulateIndexesFromUTxOs).not.toHaveBeenCalled();
            expect(store.redisClientCall('get', getApiScannerLeaseKey())).toBe('existing-owner');
        } else {
            await expect(scannerModule.runSideload('reindex')).resolves.toMatchObject({ ranReindex: true, ranReimport: false });
            expect(store.repopulateIndexesFromUTxOs).toHaveBeenCalledTimes(1);
            expect(handlesRepo.setMetrics.mock.calls.map(([metrics]) => metrics.lockLambdas).filter(Boolean)).toEqual([LockedLambdaReason.REINDEX]);
            expect(handlesRepo.setMetrics).toHaveBeenLastCalledWith({ lockLambdas: LockedLambdaReason.UNLOCKED });
            expect(store.redisClientCall('get', getApiScannerLeaseKey())).toBeUndefined();
        }
    });

    // Invariant: the function-url reindex shortcut must NOT run concurrently with a
    // cron-triggered scan. The lease is the mutex; if a shortcut request can't acquire it,
    // the scanner is actively writing to Valkey and we refuse the shortcut with 409 rather
    // than racing the writer. Failure mode: before the fix, the shortcut bypassed the lease
    // and ran updateHandleIndexes concurrently with the active scan on the same keys.
    it('lambdaHandler refuses reindex shortcut with 409 when lease is held', async () => {
        const { handlesRepo, scannerModule, store } = setup({ whitelistedApiKeys: 'allowed-a' });
        handlesRepo.getMetrics.mockReturnValue({ lockLambdas: LockedLambdaReason.UNLOCKED });
        // Pre-seed the lease so acquireScannerLease returns false
        scannerModule.Internal.acquireScannerLease('existing-owner');
        const functionUrlEvent = {
            requestContext: { http: { method: 'POST', path: '/reindex' } },
            headers: { 'api-key': 'allowed-a' }
        } as any;

        const result = await scannerModule.lambdaHandler(functionUrlEvent, {} as any);

        expect(result).toEqual(expect.objectContaining({ statusCode: 409 }));
        expect(JSON.parse(result.body)).toEqual(expect.objectContaining({ shortcut: 'reindex' }));
        expect(store.repopulateIndexesFromUTxOs).not.toHaveBeenCalled();
    });

    it('reuses scanner initialization across warm invocations', async () => {
        const { handlesRepo, scannerModule, store } = setup();
        store.getIndexSchemaVersion.mockReturnValue(1);
        handlesRepo.getMetrics.mockReturnValue({
            lockLambdas: LockedLambdaReason.UNLOCKED,
            indexSchemaVersion: 1,
            currentBlockHash: 'start_hash',
            currentSlot: 100,
            lastMaxRollbackCheck: Date.now()
        });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([] as never);

        await scannerModule.lambdaHandler({} as any, {} as any);
        await scannerModule.lambdaHandler({} as any, {} as any);

        expect(handlesRepo.initialize).toHaveBeenCalledTimes(1);
    });

    it('uses the default rollback offset when processRollback omits rollbackOffset', async () => {
        const { scannerModule } = setup();
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([] as never);

        await scannerModule.Internal.processRollback({ currentSlot: 100 });

        expect(mockedHelpers.fetchPaginatedResults).toHaveBeenCalledWith('blocks/4980/next', Infinity, { minIntervalMs: 0, beforeStart: expect.any(Function) });
    });

    it('returns early when rollback provider blocks are all ahead of current slot', async () => {
        const { scannerModule, store } = setup();
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'future_block', slot: 200 }] as never);

        await scannerModule.Internal.processRollback({ currentSlot: 100, rollbackOffset: 20 });

        expect(store.getValuesFromOrderedSet).not.toHaveBeenCalled();
    });

    it('handles null asset_utxos response during rollback handle lookup', async () => {
        const { handlesRepo, pipelineResponses, scannerModule, store } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentSlot: 300, lockLambdas: LockedLambdaReason.UNLOCKED });
        store.getValuesFromOrderedSet.mockReturnValue(['u1']);
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'provider_a', slot: 200 }] as never);

        const providerUtxo = buildUtxo({ id: 'u1', slot: 200, blockHash: 'provider_a', assetName: 'asset-a' });
        pipelineResponses.push(
            // Orphan u1 to reach the asset_utxos path under the new delta-based rollback check.
            [buildUtxo({ id: 'u1', slot: 200, blockHash: 'api_a', assetName: 'asset-a' })],
            [{ name: 'asset-a', policy: 'policy-a', hex: 'asset-a', resolved_addresses: { ada: knownAddress } }]
        );

        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs') return [{ tx_hash: 'provider_tx_1' }] as never;
            if (path === 'asset_utxos') return null as never;
            if (path === 'tx_info' && body?.includes('provider_tx_1')) return [{ source: 'provider' }] as never;
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockImplementation((txs: any[]) => {
            if (txs?.[0]?.source === 'provider') return [providerUtxo] as never;
            return [] as never;
        });

        await scannerModule.Internal.checkRollback();

        expect(mockedHelpers.fetchKoios).toHaveBeenCalledWith('asset_utxos', 'POST', expect.any(String));
    });

    it('uses currentSlot default in checkRollback when metrics omit it', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([] as never);

        await scannerModule.Internal.checkRollback();

        expect(mockedHelpers.fetchPaginatedResults).toHaveBeenCalledWith('blocks/4980/next', Infinity, { minIntervalMs: 0, beforeStart: expect.any(Function) });
    });

    it('scan tolerates null block_txs responses', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'block_newer', slot: 101, confirmations: 5 }] as never);
        mockedHelpers.fetchKoios.mockImplementation(async (path: string) => {
            if (path === 'block_txs') return null as never;
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);

        await scannerModule.Internal.scan();

        expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).toHaveBeenCalledWith([], expect.anything());
        expect(handlesRepo.removeUTxOs).not.toHaveBeenCalled();
    });

    it('scan recovers from Blockfrost without crashing when tx_info returns null for a requested hash', async () => {
        // Null tx_info response yields zero rows — the coverage check fires
        // and pauses the scan rather than crashing or silently advancing
        // past the missed tx. Pre-halt behaviour processed an empty txList
        // and called downstream handlers with []; the halt now skips them.
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'block_newer', slot: 101, confirmations: 5 }] as never);
        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs' && body?.includes('block_newer')) return [{ tx_hash: 'tx_newer' }] as never;
            if (path === 'tx_info' && body?.includes('tx_newer')) return null as never;
            return [] as never;
        });
        mockedHelpers.fetchBlockfrostTxInfo.mockResolvedValue({ tx_hash: 'tx_newer', block_hash: 'block_newer', block_height: 1, valid_contract: true, absolute_slot: 101, inputs: [], outputs: [], assets_minted: [], metadata: {}, reference_inputs: [] } as never);
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([
            { ...buildUtxo({ id: 'scan_newer#0', slot: 101, blockHash: 'block_newer', assetName: 'asset-a' }), handles: undefined }
        ] as never);

        await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();

        expect(mockedHelpers.fetchBlockfrostTxInfo).toHaveBeenCalledWith('tx_newer', expect.anything());
        expect(handlesRepo.removeUTxOs).not.toHaveBeenCalled();
    });

    it('scan defaults handleNames to empty when UTxO collection flatMap returns undefined', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'block_newer', slot: 101, confirmations: 5 }] as never);
        mockedHelpers.fetchKoios.mockResolvedValue([] as never);
        const builtUtxos: any[] = [];
        (builtUtxos as any).flatMap = () => undefined;
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue(builtUtxos as never);

        await scannerModule.Internal.scan();

        expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).toHaveBeenCalledWith(expect.anything(), expect.anything());
    });

    it('returns early for locked lambdas without stale timeout configuration', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({
            lockLambdas: 'UNKNOWN_LOCK' as any,
            lockLambdasTimestamp: Date.now() - 20 * 60 * 1000
        });

        await scannerModule.lambdaHandler({} as any, {} as any);

        expect(handlesRepo.setMetrics).not.toHaveBeenCalledWith({ lockLambdas: LockedLambdaReason.UNLOCKED });
        expect(mockedHelpers.fetchPaginatedResults).not.toHaveBeenCalled();
    });

    it('does not renew lease when heartbeat sees a different owner', async () => {
        const { handlesRepo, scannerModule, store } = setup();
        handlesRepo.getMetrics.mockReturnValue({
            lockLambdas: LockedLambdaReason.UNLOCKED,
            indexSchemaVersion: 1,
            currentBlockHash: 'start_hash',
            currentSlot: 100,
            lastMaxRollbackCheck: Date.now()
        });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([] as never);

        const originalRedisClientCall = store.redisClientCall.getMockImplementation();
        const setIntervalSpy = jest.spyOn(global, 'setInterval').mockImplementation(((callback: TimerHandler) => {
            (callback as CallableFunction)();
            return { unref: jest.fn() } as any;
        }) as any);
        store.redisClientCall.mockImplementation((cmd: string, ...args: any[]) => {
            if (cmd === 'get' && args[0] === getApiScannerLeaseKey()) return 'another-owner';
            return originalRedisClientCall?.(cmd, ...args);
        });

        try {
            await scannerModule.lambdaHandler({} as any, {} as any);
        } finally {
            setIntervalSpy.mockRestore();
        }

        expect(store.redisClientCall).not.toHaveBeenCalledWith('pexpire', getApiScannerLeaseKey(), expect.any(Number));
    });

    it('handles lease release errors without failing the invocation', async () => {
        const { handlesRepo, scannerModule, store } = setup();
        handlesRepo.getMetrics.mockReturnValue({
            lockLambdas: LockedLambdaReason.UNLOCKED,
            indexSchemaVersion: 1,
            currentBlockHash: 'start_hash',
            currentSlot: 100,
            lastMaxRollbackCheck: Date.now()
        });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([] as never);

        const originalRedisClientCall = store.redisClientCall.getMockImplementation();
        const setIntervalSpy = jest.spyOn(global, 'setInterval').mockImplementation((() => ({ unref: jest.fn() }) as any) as any);
        store.redisClientCall.mockImplementation((cmd: string, ...args: any[]) => {
            if (cmd === 'customCommand' && args[0]?.[3] === getApiScannerLeaseKey() && String(args[0][1]).includes('DEL')) {
                throw new Error('release failed');
            }
            return originalRedisClientCall?.(cmd, ...args);
        });

        try {
            await expect(scannerModule.lambdaHandler({} as any, {} as any)).resolves.toEqual({
                isBase64Encoded: false,
                statusCode: 200,
                body: ''
            });
            expect(store.redisClientCall).toHaveBeenCalledWith('customCommand', ['EVAL', expect.stringContaining('DEL'), '1', getApiScannerLeaseKey(), expect.any(String)]);
        } finally {
            setIntervalSpy.mockRestore();
        }
    });

    it('treats missing indexSchemaVersion metric as zero for schema upgrade checks', async () => {
        const { handlesRepo, scannerModule, store } = setup();
        store.getIndexSchemaVersion.mockReturnValue(1);
        handlesRepo.getMetrics.mockReturnValue({
            lockLambdas: LockedLambdaReason.UNLOCKED,
            currentBlockHash: 'head',
            currentSlot: 10
        });

        await scannerModule.lambdaHandler({} as any, {} as any);

        expect(store.repopulateIndexesFromUTxOs).toHaveBeenCalledTimes(1);
    });

    it('scan falls back to Blockfrost when Koios block_txs fails with non-retriable error', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });

        mockedHelpers.fetchPaginatedResults.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('blocks/start_hash/next')) {
                return [{ hash: 'block_a', slot: 100, confirmations: 5 }] as never;
            }
            return [] as never;
        });

        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs') {
                throw new Error('Koios internal server error');
            }
            if (path === 'tx_info') {
                const parsedBody = JSON.parse(body ?? '{}');
                return (parsedBody._tx_hashes ?? []).map((txHash: string) => ({
                    tx_hash: txHash,
                    block_hash: 'block_a',
                    valid_contract: true,
                    inputs: []
                })) as never;
            }
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);
        mockedHelpers.fetchBlockfrostTxHashes.mockResolvedValue([{ block_hash: 'block_a', tx_hash: 'tx_fallback' }] as never);

        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();

            expect(mockedHelpers.fetchBlockfrostTxHashes).toHaveBeenCalledWith(['block_a'], { minIntervalMs: 0, beforeStart: expect.any(Function) });
            const txInfoCalls = mockedHelpers.fetchKoios.mock.calls.filter((call) => call[0] === 'tx_info');
            expect(txInfoCalls.length).toBeGreaterThan(0);
            expect(JSON.parse(txInfoCalls[0][2] as string)._tx_hashes).toContain('tx_fallback');
        } finally {
            logSpy.mockRestore();
            warnSpy.mockRestore();
        }
    });

    it('scan falls back to Blockfrost when Koios tx_info fails with non-retriable error', async () => {
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });

        mockedHelpers.fetchPaginatedResults.mockResolvedValue([
            { hash: 'block_a', slot: 100, confirmations: 5 }
        ] as never);
        mockedHelpers.fetchKoios.mockImplementation(async (path: string) => {
            if (path === 'block_txs') return [{ tx_hash: 'tx_a' }] as never;
            if (path === 'tx_info') {
                throw new Error('Koios internal server error');
            }
            return [] as never;
        });
        const fallbackTxInfo = { tx_hash: 'tx_a', block_hash: 'block_a', block_height: 1, valid_contract: true, absolute_slot: 100, inputs: [], outputs: [], assets_minted: [], metadata: {}, reference_inputs: [] };
        mockedHelpers.fetchBlockfrostTxInfo.mockResolvedValue(fallbackTxInfo as never);
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);

        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();

            expect(mockedHelpers.fetchBlockfrostTxInfo).toHaveBeenCalledWith('tx_a', { minIntervalMs: 0, beforeStart: expect.any(Function) });
        } finally {
            logSpy.mockRestore();
            warnSpy.mockRestore();
        }
    });

    it('holds a block with unproved fallback effects and warns without an error alert', async () => {
        // Invariant: unproved Blockfrost effects do not advance this block or emit an ERROR alert.
        // Replacing the proof-error handling with the generic catch throws and emits scannerLambda.error.
        const { handlesRepo, store, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'block_a', slot: 100, confirmations: 5 }] as never);
        mockedHelpers.fetchKoios.mockImplementation(async (path: string) => {
            if (path === 'block_txs') return [{ tx_hash: 'tx_a' }] as never;
            if (path === 'tx_info') throw new Error('Koios unavailable');
            return [] as never;
        });
        mockedHelpers.fetchBlockfrostTxInfo.mockRejectedValue(new scannerModule.ProviderSourceProofError('unproved fallback effects'));
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            await expect(scannerModule.Internal.scan()).resolves.toBe(false);
            expect(store.recordScannedBlock).not.toHaveBeenCalledWith(100, 'block_a');
            expect(handlesRepo.setMetrics).not.toHaveBeenCalledWith(expect.objectContaining({ currentBlockHash: 'block_a' }));
            const logs = JSON.stringify([...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]);
            expect(logs).toContain('scannerLambda.providerSourceProofUnavailable');
            expect(logs).not.toContain('scannerLambda.error');
        } finally {
            logSpy.mockRestore();
            warnSpy.mockRestore();
            errorSpy.mockRestore();
        }
    });

    it('scan reads txs missing from a short Koios tx_info response from Blockfrost and advances', async () => {
        // Validates: when Koios tx_info answers 200 with fewer rows than requested, the missing tx is
        // read from Blockfrost and the block is processed instead of pausing the scan.
        // Failure mode caught: pausing on every invocation because the fallback only ran on thrown errors.
        const { handlesRepo, store, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });

        mockedHelpers.fetchPaginatedResults.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('blocks/start_hash/next')) {
                return [{ hash: 'block_a', slot: 100, confirmations: 5 }] as never;
            }
            return [] as never;
        });

        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path === 'block_txs') {
                return [{ tx_hash: 'tx_present' }, { tx_hash: 'tx_dropped' }] as never;
            }
            if (path === 'tx_info') {
                const parsedBody = JSON.parse(body ?? '{}');
                const requested: string[] = parsedBody._tx_hashes ?? [];
                // Simulate Koios returning only one of the two requested rows.
                return requested
                    .filter((hash) => hash !== 'tx_dropped')
                    .map((tx_hash) => ({
                        tx_hash,
                        block_hash: 'block_a',
                        block_height: 1,
                        valid_contract: true,
                        absolute_slot: 100,
                        inputs: [],
                        outputs: [],
                        assets_minted: [],
                        metadata: {},
                        reference_inputs: []
                    })) as never;
            }
            return [] as never;
        });

        mockedHelpers.fetchBlockfrostTxInfo.mockResolvedValue({ tx_hash: 'tx_dropped', block_hash: 'block_a', block_height: 1, valid_contract: true, absolute_slot: 100, inputs: [], outputs: [], assets_minted: [], metadata: {}, reference_inputs: [] } as never);
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);

        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();

            expect(mockedHelpers.fetchBlockfrostTxInfo).toHaveBeenCalledTimes(1);
            expect(mockedHelpers.fetchBlockfrostTxInfo).toHaveBeenCalledWith('tx_dropped', expect.anything());
            expect(store.recordScannedBlock).toHaveBeenCalledWith(100, 'block_a');
        } finally {
            logSpy.mockRestore();
            warnSpy.mockRestore();
        }
    });

    it('scan reads a block Koios returns zero txs for from Blockfrost and advances; pauses if Blockfrost is short too', async () => {
        // Validates: Koios block_txs short vs Blockfrost tx_count falls back to Blockfrost's tx list; only
        // when Blockfrost is also short does the scan pause.
        // Failure mode caught: hundreds of daily 'coverage incomplete' pauses on one block.
        for (const blockfrostRows of [[{ block_hash: 'block_k', tx_hash: 'tx_1' }, { block_hash: 'block_k', tx_hash: 'tx_2' }], [{ block_hash: 'block_k', tx_hash: 'tx_1' }]]) {
            const advances = blockfrostRows.length === 2;
            jest.clearAllMocks();
            const { handlesRepo, store, scannerModule } = setup();
            handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
            mockedHelpers.fetchPaginatedResults.mockImplementation(async (endpoint: string) =>
                (endpoint.includes('blocks/start_hash/next') ? [{ hash: 'block_k', slot: 100, confirmations: 5, tx_count: 2 }] : []) as never);
            mockedHelpers.fetchKoios.mockImplementation(async (path: string, _m?: string, body?: string) => {
                if (path === 'tx_info') return (JSON.parse(body ?? '{}')._tx_hashes ?? []).map((tx_hash: string) => ({ tx_hash, block_hash: 'block_k', block_height: 1, valid_contract: true, absolute_slot: 100, inputs: [], outputs: [], assets_minted: [], metadata: {}, reference_inputs: [] })) as never;
                return [] as never;
            });
            mockedHelpers.fetchBlockfrostTxHashes.mockResolvedValue(blockfrostRows as never);
            mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
            try {
                await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();
                expect(mockedHelpers.fetchBlockfrostTxHashes).toHaveBeenCalledWith(['block_k'], expect.anything());
                if (advances) expect(store.recordScannedBlock).toHaveBeenCalledWith(100, 'block_k');
                else expect(store.recordScannedBlock).not.toHaveBeenCalledWith(100, 'block_k');
            } finally {
                logSpy.mockRestore();
            }
        }
    });

    it('scan halts when Koios block_txs returns fewer rows than Blockfrost tx_count for a block', async () => {
        // Validates: when Blockfrost lists a block as having N txs (via the
        // tx_count field on `blocks/{hash}/next`) but Koios's block_txs
        // returns fewer rows for that same block hash, the providers
        // disagree about this block's contents — typically because the
        // block is inside the k=2160 reorg window on Blockfrost's chain
        // but NOT on Koios's chain. The scanner halts at that block so it
        // doesn't silently accept Koios's empty answer as truth and
        // advance currentSlot through divergent territory.
        // Failure mode caught: regression to the 2026-05-06 23:11 PDT
        // preview behavior, where every block_txs response was empty for
        // 16+ hours yet currentSlot kept advancing.
        const { handlesRepo, store, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });

        mockedHelpers.fetchPaginatedResults.mockImplementation(async (endpoint: string) => {
            if (endpoint.includes('blocks/start_hash/next')) {
                // Blockfrost says this block has 2 txs.
                return [{ hash: 'block_divergent', slot: 100, confirmations: 5, tx_count: 2 }] as never;
            }
            return [] as never;
        });

        mockedHelpers.fetchKoios.mockImplementation(async (path: string) => {
            if (path === 'block_txs') {
                // Koios returns nothing for this block hash — its chain
                // doesn't include block_divergent.
                return [] as never;
            }
            return [] as never;
        });
        mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([] as never);

        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();

            // Negative control: scanner must NOT advance past block_divergent
            // when block_txs row count (0) is short of Blockfrost tx_count (2).
            expect(handlesRepo.setMetrics).not.toHaveBeenCalledWith(
                expect.objectContaining({ currentBlockHash: 'block_divergent' })
            );
            expect(store.recordScannedBlock).not.toHaveBeenCalledWith(100, 'block_divergent');
            expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).not.toHaveBeenCalled();
        } finally {
            logSpy.mockRestore();
            warnSpy.mockRestore();
        }
    });

    // Koios answers at most 1000 rows per request. Fake that cap, and answer tx_info for any hash.
    const fakeKoiosWithRowCap = (txsByBlock: Record<string, number>, onTxInfo?: (body: string) => Promise<void>) => {
        const rows = Object.entries(txsByBlock).flatMap(([block_hash, n]) =>
            Array.from({ length: n }, (_, i) => ({ block_hash, tx_hash: `${block_hash}_tx${String(i).padStart(61 - block_hash.length, '0')}` })));   // 64-char hashes, like real ones
        mockedHelpers.fetchKoios.mockImplementation(async (path: string, _method?: string, body?: string) => {
            if (path.startsWith('block_txs')) {
                const offset = Number(new URLSearchParams(path.split('?')[1] ?? '').get('offset') ?? 0);
                const wanted = new Set(JSON.parse(body ?? '{}')._block_hashes);
                return rows.filter((r) => wanted.has(r.block_hash)).slice(offset, offset + 1000) as never;
            }
            if (path === 'tx_info') {
                await onTxInfo?.(body ?? '');
                return JSON.parse(body ?? '{}')._tx_hashes.map((h: string) => ({ tx_hash: h, block_hash: h.split('_tx')[0], valid_contract: true, inputs: [], outputs: [], assets_minted: [] })) as never;
            }
            return [] as never;
        });
    };

    it('scan reads every block_txs page so a chunk with more than 1000 txs is not paused (mainnet 2026-10-11)', async () => {
        // Invariant: the scanner advances through a chunk whose blocks hold >1000 txs in total.
        // Failure caught: an unpaged block_txs request lost rows past 1000, block_b looked short of its
        // Blockfrost tx_count, and every invocation paused there (RDM stuck ~25 min behind tip).
        const { handlesRepo, store, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([
            { hash: 'block_a', slot: 100, confirmations: 6, tx_count: 600 },
            { hash: 'block_b', slot: 120, confirmations: 5, tx_count: 600 }
        ] as never);
        fakeKoiosWithRowCap({ block_a: 600, block_b: 600 });
        const warnSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            await scannerModule.Internal.scan();
        } finally {
            warnSpy.mockRestore();
        }
        expect(store.recordScannedBlock).toHaveBeenCalledWith(120, 'block_b');
        const txInfoHashes = mockedHelpers.fetchKoios.mock.calls.filter((c) => c[0] === 'tx_info').flatMap((c) => JSON.parse(c[2] as string)._tx_hashes);
        expect(new Set(txInfoHashes).size).toBe(1200);
    }, 20_000);

    it('scan fetches tx_info batches in parallel while starting no more than 6 per second', async () => {
        // Invariant: a 1000-tx chunk is fetched with several tx_info requests in flight, never more than
        // 6, and request starts stay >=1/6 s apart (the Koios rate we promised).
        // Failure caught: one-at-a-time tx_info (~4.5s each) made a 1000-tx chunk take ~140s.
        const { handlesRepo, store, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'block_a', slot: 100, confirmations: 5, tx_count: 420 }] as never);
        let inFlight = 0; let maxInFlight = 0; const starts: number[] = [];
        fakeKoiosWithRowCap({ block_a: 420 }, async () => {
            starts.push(Date.now()); inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 1200));
            inFlight--;
        });
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        // Fake clock: real timers let event-loop lag in a busy suite wake one worker late and the next
        // on time, shrinking the observed gap below the scheduled 167 ms although the limiter is correct.
        jest.useFakeTimers();
        try {
            const scanning = scannerModule.Internal.scan();
            let done = false;
            void scanning.finally(() => { done = true; });
            while (!done) await jest.advanceTimersByTimeAsync(50);
            await scanning;
        } finally {
            jest.useRealTimers();
            logSpy.mockRestore();
        }
        expect(store.recordScannedBlock).toHaveBeenCalledWith(100, 'block_a');
        expect(starts.length).toBeGreaterThan(6);     // more batches than workers, so the cap is exercised
        expect(maxInFlight).toBe(6);
        const gaps = starts.slice(1).map((t, i) => t - starts[i]);
        expect(Math.min(...gaps)).toBeGreaterThanOrEqual(160);
    }, 20_000);

    it('scan waits at least the Koios Retry-After before retrying a throttled tx_info', async () => {
        // Invariant: a 429 with Retry-After is honored (rate limits are law), not retried on the fixed 500ms backoff.
        // Failure caught: retrying early burns the shared Koios quota and gets throttled again.
        const { handlesRepo, store, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'block_a', slot: 100, confirmations: 5, tx_count: 2 }] as never);
        const starts: number[] = [];
        fakeKoiosWithRowCap({ block_a: 2 }, async () => {
            starts.push(Date.now());
            if (starts.length === 1) {
                const error: any = new Error('Koios tx_info request failed: 429 Too Many Requests');
                error.status = 429; error.retryAfterMs = 1500;
                throw error;
            }
        });
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            await scannerModule.Internal.scan();
        } finally {
            logSpy.mockRestore();
        }
        expect(store.recordScannedBlock).toHaveBeenCalledWith(100, 'block_a');
        expect(starts).toHaveLength(2);
        expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(1450);   // timer granularity; the fixed backoff is 500
    }, 10_000);

    it('queued workers obey a newly stated provider-wide wait', async () => {
        // Invariant: queued six-worker reservations obey a provider hold announced after they booked.
        // Failure caught: sleeping once and starting early; restoring the old gate fails at ~167ms.
        const { handlesRepo, store, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'block_a', slot: 100, confirmations: 5, tx_count: 420 }] as never);
        const starts: number[] = [];
        fakeKoiosWithRowCap({ block_a: 420 }, async () => {
            starts.push(Date.now());
            if (starts.length === 1) {
                const error: any = new Error('Koios tx_info request failed: 429 Too Many Requests');
                error.status = 429; error.retryAfterMs = 1500;
                throw error;
            }
        });
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            await scannerModule.Internal.scan();
        } finally {
            logSpy.mockRestore();
        }
        expect(store.recordScannedBlock).toHaveBeenCalledWith(100, 'block_a');
        expect(starts.length).toBeGreaterThan(6);
        expect(Math.min(...starts.slice(1).map((t) => t - starts[0]))).toBeGreaterThanOrEqual(1450); // timer granularity
        for (let i = 2; i < starts.length; i++) expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(150); // pacing survives the hold
    }, 10_000);


    it.each([
        ['beyond deadline', 720_001, 420, false],
        ['exact deadline', 720_000, 420, false],
        ['before deadline', 719_000, 70, true]
    ])('queued provider hold %s admits no expired requests', async (_name, holdMs, txCount, completes) => {
        // Invariant: waiting for a provider hold never removes the scanner hard deadline.
        // Failure caught: checking only before the wait admits expired requests; deleting
        // the gate deadline check makes the exact/beyond deadline cases fail.
        jest.useFakeTimers({ now: 1_000_000 });
        const { handlesRepo, store, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'block_a', slot: 100, confirmations: 5, tx_count: txCount }] as never);
        const starts: number[] = [];
        fakeKoiosWithRowCap({ block_a: txCount }, async () => {
            starts.push(Date.now() - 1_000_000);
            if (starts.length === 1) {
                const error: any = new Error('Koios tx_info request failed: 429 Too Many Requests');
                error.status = 429;
                error.retryAfterMs = holdMs - starts[0]; // hold ends at the chosen invocation-relative instant
                throw error;
            }
        });
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            const scan = scannerModule.Internal.scan();
            await jest.advanceTimersByTimeAsync(725_000);
            await scan;
            expect(starts.filter((start) => start >= 720_000)).toEqual([]);
            if (completes) {
                expect(starts.length).toBeGreaterThan(1);
                expect(Math.min(...starts.slice(1))).toBeGreaterThanOrEqual(holdMs);
                expect(store.recordScannedBlock).toHaveBeenCalledWith(100, 'block_a');
            } else {
                expect(starts).toHaveLength(1);
                expect(starts[0]).toBeLessThan(720_000);
                // This regression covers request admission, not scan-progress recovery.
            }
        } finally {
            logSpy.mockRestore();
            jest.useRealTimers();
        }
    });

    it('independent review: final retry response holds split requests', async () => {
        // Invariant: even the response that exhausts local retries establishes the provider-wide wait.
        // Failure caught: split children start early because only the retry branch registers Retry-After.
        // Negative control: the original primary already fails; registration removal must restore that failure.
        jest.useFakeTimers({ now: 1_000_000 });
        const { handlesRepo, scannerModule } = setup();
        handlesRepo.getMetrics.mockReturnValue({ currentBlockHash: 'start_hash', lockLambdas: LockedLambdaReason.UNLOCKED });
        mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'block_a', slot: 100, confirmations: 5, tx_count: 70 }] as never);
        fakeKoiosWithRowCap({ block_a: 70 });
        const network = mockedHelpers.fetchKoios.getMockImplementation()!;
        const attempts = new Map<string, number>();
        const splits: number[] = [];
        let terminalAt: number | undefined;
        mockedHelpers.fetchKoios.mockImplementation(async (path, method, body) => {
            if (path === 'tx_info') {
                const hashes = JSON.parse(body!)._tx_hashes as string[];
                if (hashes.length === 35) {
                    const attempt = (attempts.get(hashes[0]) ?? 0) + 1;
                    attempts.set(hashes[0], attempt);
                    if (attempt <= 4) {
                        const error: any = new Error('Koios terminal provider hold');
                        error.status = attempt === 4 ? 429 : 503;
                        if (attempt === 4) {
                            terminalAt ??= Date.now();
                            error.retryAfterMs = 5_000;
                        }
                        throw error;
                    }
                } else {
                    splits.push(Date.now());
                }
            }
            return network(path, method, body);
        });
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            const scan = scannerModule.Internal.scan();
            await jest.advanceTimersByTimeAsync(50_000);
            await scan;
            expect(terminalAt).toBeGreaterThan(1_000_000);
            expect(splits.length).toBeGreaterThan(0);
            expect(Math.min(...splits)).toBeGreaterThanOrEqual(terminalAt! + 5_000);
        } finally {
            logSpy.mockRestore();
            jest.useRealTimers();
        }
    });

    // NOTE: datum_info Blockfrost fallback is tested via fetchBlockfrostDatumCbor in helpers.blockfrost-fallback.test.ts.
    // A scanner-level datum_info fallback test is impractical here because asyncForEach in kora-labs-common
    // creates a dangling rejected promise during its internal delay, which triggers Jest's unhandled rejection detection.

    // ===== Demeter UTxORPC integration =====
    describe('Demeter UTxORPC integration', () => {
        it.each(['deep-gap', 'short-gap', 'rollback-invalid-window'])('lambdaHandler selects the expected Preview provider boundary for %s', async scenario => {
            // Invariant: the actual handler's chosen branch determines which provider requests are dispatched.
            // Routing deep catchup to WatchTx, short catchup to provider blocks, or fetching before an invalid rollback window fails these assertions.
            const { handlesRepo, scannerModule, store } = setup();
            const calls: string[] = [];
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            const tip = scenario === 'short-gap' ? 170 : 5000;
            mockedHelpers.blockfrostApiCall.mockImplementation(async (endpoint: string) => {
                calls.push(`rest:${endpoint}`);
                if (endpoint === 'blocks/latest') return { ok: true, status: 200, json: async () => ({ hash: 'tip_hash', slot: tip, height: 5000 }) } as never;
                if (endpoint === 'blocks/start_hash') return { ok: scenario !== 'rollback-invalid-window', status: scenario === 'rollback-invalid-window' ? 404 : 200, json: async () => ({}) } as never;
                throw new Error(`Unexpected REST endpoint: ${endpoint}`);
            });
            mockedHelpers.fetchPaginatedResults.mockImplementation(async (endpoint: string) => {
                calls.push(`listing:${endpoint}`);
                if (scenario === 'deep-gap' && endpoint === 'blocks/start_hash/next') return [{ hash: 'next_block', previous_block: 'start_hash', slot: 140, confirmations: 1, tx_count: 1 }] as never;
                if (scenario === 'rollback-invalid-window' && endpoint.startsWith('blocks/')) return [{ hash: 'wrong_tip', previous_block: 'wrong_parent', slot: 140, height: 1 }] as never;
                throw new Error(`Unexpected block listing: ${endpoint}`);
            });
            mockedHelpers.fetchKoios.mockImplementation(async path => {
                calls.push(`koios:${path}`);
                if (scenario === 'deep-gap' && path === 'block_txs') return [{ block_hash: 'next_block', tx_hash: 'tx_first' }] as never;
                if (scenario === 'deep-gap' && path === 'tx_info') return [{ tx_hash: 'tx_first', block_hash: 'next_block', absolute_slot: 140, tx_block_index: 0, valid_contract: true, inputs: [], outputs: [], assets_minted: [] }] as never;
                throw new Error(`Unexpected Koios endpoint: ${path}`);
            });
            mockedDemeter.scanDemeterBlocks.mockResolvedValue({ hash: 'tip_hash', slot: tip } as never);
            if (scenario === 'rollback-invalid-window') {
                await expect(scannerModule.lambdaHandler({} as any, {} as any)).rejects.toThrow();
            } else {
                await scannerModule.lambdaHandler({} as any, {} as any);
            }
            const urls = (global.fetch as jest.Mock).mock.calls.map(([url]) => new URL(String(url)));
            if (scenario === 'deep-gap') {
                expect(mockedDemeter.scanDemeterBlocks).not.toHaveBeenCalled();
                expect(calls).toEqual(['rest:blocks/latest', 'rest:blocks/start_hash', 'listing:blocks/start_hash/next', 'rest:blocks/latest', 'koios:block_txs', 'koios:tx_info']);
                expect(urls.map(url => `${url.host}${url.pathname}`)).toEqual(['preview.koios.rest/api/v1/block_txs', 'preview.koios.rest/api/v1/tx_info']);
                expect(store.recordScannedBlock).toHaveBeenCalledWith(140, 'next_block');
                expect(handlesRepo.setMetrics).toHaveBeenCalledWith(expect.objectContaining({ currentBlockHash: 'next_block', currentSlot: 140 }));
            } else {
                expect(urls).toEqual([]);
                expect(store.recordScannedBlock).not.toHaveBeenCalled();
                expect(handlesRepo.setMetrics.mock.calls.some(([metrics]: [Record<string, unknown>]) => 'currentBlockHash' in metrics || 'currentSlot' in metrics)).toBe(false);
                if (scenario === 'short-gap') expect(mockedDemeter.scanDemeterBlocks).toHaveBeenCalled();
                else expect(mockedDemeter.scanDemeterBlocks).not.toHaveBeenCalled();
            }
        });

        it.each(['wrong-parent', 'wrong-detail-block', 'missing-index'])('lambdaHandler holds a contradictory Preview deep-gap chunk: %s', async scenario => {
            // Invariant: contradictory ancestry or unproved transaction ordering cannot advance this chunk's cursor.
            // Removing the relevant ancestry, association, or ordering check reaches the observable block write.
            const { handlesRepo, scannerModule, store } = setup();
            const calls: string[] = [];
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedHelpers.blockfrostApiCall.mockImplementation(async endpoint => {
                calls.push(`rest:${endpoint}`);
                if (endpoint === 'blocks/latest') return { ok: true, json: async () => ({ hash: 'tip_hash', slot: 5000, height: 5000 }) } as never;
                if (endpoint === 'blocks/start_hash') return { ok: true, status: 200 } as never;
                throw new Error(`Unexpected REST endpoint: ${endpoint}`);
            });
            mockedHelpers.fetchPaginatedResults.mockImplementation(async endpoint => {
                calls.push(`listing:${endpoint}`);
                if (endpoint !== 'blocks/start_hash/next') throw new Error(`Unexpected block listing: ${endpoint}`);
                return [{ hash: 'next_block', previous_block: scenario === 'wrong-parent' ? 'other' : 'start_hash', slot: 140, confirmations: 1, tx_count: 1 }] as never;
            });
            mockedHelpers.fetchKoios.mockImplementation(async path => {
                calls.push(`koios:${path}`);
                if (path === 'block_txs') return [{ block_hash: 'next_block', tx_hash: 'tx_first' }] as never;
                if (path === 'tx_info') return [{ tx_hash: 'tx_first', block_hash: scenario === 'wrong-detail-block' ? 'other' : 'next_block',
                    absolute_slot: 140, tx_block_index: scenario === 'missing-index' ? undefined : 0,
                    valid_contract: true, inputs: [], outputs: [], assets_minted: [] }] as never;
                throw new Error(`Unexpected Koios endpoint: ${path}`);
            });
            await scannerModule.lambdaHandler({} as any, {} as any);
            const prefix = ['rest:blocks/latest', 'rest:blocks/start_hash', 'listing:blocks/start_hash/next'];
            expect(calls).toEqual(scenario === 'wrong-parent' ? prefix : [...prefix, 'rest:blocks/latest', 'koios:block_txs', 'koios:tx_info']);
            expect(store.recordScannedBlock).not.toHaveBeenCalled();
            expect(handlesRepo.setMetrics.mock.calls.some(([metrics]: [Record<string, unknown>]) => 'currentBlockHash' in metrics || 'currentSlot' in metrics)).toBe(false);
            expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).not.toHaveBeenCalled();
            expect(mockedDemeter.scanDemeterBlocks).not.toHaveBeenCalled();
        });

        it.each(['duplicate', 'distinct-index', 'unknown-validity'])('Preview deep-gap checks explicit successful-input contradictions across the fetched chunk: %s', async scenario => {
            // Invariant: two explicitly successful transactions cannot consume the same outpoint in one fetched chunk.
            // Removing the chunk check reaches the first block's observable mutation in the duplicate case.
            const { handlesRepo, scannerModule, store } = setup();
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedHelpers.blockfrostApiCall.mockImplementation(async endpoint => endpoint === 'blocks/latest'
                ? { ok: true, json: async () => ({ hash: 'tip_hash', slot: 5000, height: 5000 }) } as never
                : { ok: true, status: 200 } as never);
            mockedHelpers.fetchPaginatedResults.mockResolvedValue([
                { hash: 'next_block', previous_block: 'start_hash', slot: 140, confirmations: 2, tx_count: 1 },
                { hash: 'later_block', previous_block: 'next_block', slot: 160, confirmations: 1, tx_count: 1 }
            ] as never);
            const outpoint = 'a'.repeat(64);
            mockedHelpers.fetchKoios.mockImplementation(async path => {
                if (path === 'block_txs') return [{ block_hash: 'next_block', tx_hash: 'tx_first' }, { block_hash: 'later_block', tx_hash: 'tx_second' }] as never;
                if (path === 'tx_info') return [
                    { tx_hash: 'tx_first', block_hash: 'next_block', absolute_slot: 140, tx_block_index: 0, valid_contract: true,
                        inputs: [{ tx_hash: outpoint, tx_index: 0 }], outputs: [], assets_minted: [] },
                    { tx_hash: 'tx_second', block_hash: 'later_block', absolute_slot: 160, tx_block_index: 0,
                        valid_contract: scenario === 'unknown-validity' ? undefined : true,
                        inputs: [{ tx_hash: outpoint, tx_index: scenario === 'distinct-index' ? 1 : 0 }], outputs: [], assets_minted: [] }
                ] as never;
                throw new Error(`Unexpected Koios endpoint: ${path}`);
            });
            await scannerModule.lambdaHandler({} as any, {} as any);
            if (scenario === 'duplicate') {
                expect(store.recordScannedBlock).not.toHaveBeenCalled();
                expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).not.toHaveBeenCalled();
                expect(handlesRepo.setMetrics.mock.calls.some(([metrics]: [Record<string, unknown>]) => 'currentBlockHash' in metrics || 'currentSlot' in metrics)).toBe(false);
            } else {
                expect(store.recordScannedBlock).toHaveBeenCalledWith(140, 'next_block');
                expect(store.recordScannedBlock).toHaveBeenCalledWith(160, 'later_block');
            }
        });

        it.each(['held', 'successor'])('characterizes an ownership change during provider fetch: %s', async scenario => {
            // Unsafe behavior characterization: a modeled successor can own the lease before normal block calls.
            // A future owner-fenced publisher must replace the successor-case attempted-write expectations with a hold.
            const { handlesRepo, scannerModule, store } = setup();
            const actualHelpers = jest.requireActual<typeof helpers>('../utils/helpers');
            mockedHelpers.buildUTxOsFromKoiosTxs.mockImplementation(actualHelpers.buildUTxOsFromKoiosTxs);
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedHelpers.blockfrostApiCall.mockImplementation(async endpoint => endpoint === 'blocks/latest'
                ? { ok: true, json: async () => ({ hash: 'tip_hash', slot: 5000, height: 5000 }) } as never
                : { ok: true, status: 200 } as never);
            mockedHelpers.fetchPaginatedResults.mockResolvedValue([
                { hash: 'next_block', previous_block: 'start_hash', slot: 140, confirmations: 1, tx_count: 1 }
            ] as never);
            let enter!: () => void;
            let resume!: () => void;
            const entered = new Promise<void>(resolve => { enter = resolve; });
            const resumed = new Promise<void>(resolve => { resume = resolve; });
            const policyId = Object.keys(HANDLE_POLICIES.preview)[0];
            mockedHelpers.fetchKoios.mockImplementation(async path => {
                if (path === 'block_txs') return [{ block_hash: 'next_block', tx_hash: 'tx_first' }] as never;
                if (path === 'tx_info') {
                    enter();
                    await resumed;
                    return [{ tx_hash: 'tx_first', block_hash: 'next_block', block_height: 1,
                        absolute_slot: 140, tx_block_index: 0, valid_contract: true,
                        inputs: [{ tx_hash: 'a'.repeat(64), tx_index: 0 }], assets_minted: [], metadata: {},
                        outputs: [{ tx_hash: 'tx_first', tx_index: 0, value: '1000000', payment_addr: { bech32: knownAddress },
                            datum_hash: null, inline_datum: null, asset_list: [{ policy_id: policyId, asset_name: '000643b0616c696365', quantity: '1' }] }] }] as never;
                }
                throw new Error(`Unexpected Koios endpoint: ${path}`);
            });
            const running = scannerModule.lambdaHandler({} as any, {} as any);
            await entered;
            const originalOwner = store.redisClientCall('get', getApiScannerLeaseKey());
            expect(typeof originalOwner).toBe('string');
            if (scenario === 'successor') store.redisClientCall('set', getApiScannerLeaseKey(), 'successor');
            expect(store.redisClientCall('get', getApiScannerLeaseKey())).toBe(scenario === 'successor' ? 'successor' : originalOwner);
            resume();
            await running;
            expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).toHaveBeenCalledWith(
                [expect.objectContaining({ id: 'tx_first#0' })], expect.anything());
            expect(handlesRepo.removeUTxOs).toHaveBeenCalledWith([`${'a'.repeat(64)}#0`]);
            expect(store.recordScannedBlock).toHaveBeenCalledWith(140, 'next_block');
            expect(handlesRepo.setMetrics).toHaveBeenCalledWith(expect.objectContaining({ currentBlockHash: 'next_block', currentSlot: 140 }));
            if (scenario === 'successor') expect(store.redisClientCall('get', getApiScannerLeaseKey())).toBe('successor');
        });

        it.each(['complete', 'later-unindexed'])('characterizes ordered block prefix progress in a fetched chunk: %s', async scenario => {
            // Invariant: a block with unproved transaction order is not applied; an earlier valid block may already advance.
            // The complete second block is the control: it must apply its effects and advance the cursor.
            const { handlesRepo, scannerModule, store } = setup();
            const actualHelpers = jest.requireActual<typeof helpers>('../utils/helpers');
            mockedHelpers.buildUTxOsFromKoiosTxs.mockImplementation(actualHelpers.buildUTxOsFromKoiosTxs);
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedHelpers.blockfrostApiCall.mockImplementation(async endpoint => endpoint === 'blocks/latest'
                ? { ok: true, json: async () => ({ hash: 'tip_hash', slot: 5000, height: 5000 }) } as never
                : { ok: true, status: 200 } as never);
            mockedHelpers.fetchPaginatedResults.mockResolvedValue([
                { hash: 'next_block', previous_block: 'start_hash', slot: 140, confirmations: 2, tx_count: 1 },
                { hash: 'later_block', previous_block: 'next_block', slot: 160, confirmations: 1, tx_count: 1 }
            ] as never);
            const policyId = Object.keys(HANDLE_POLICIES.preview)[0];
            const detail = (hash: string, block: string, slot: number, index: number | undefined, input: string, name: string) => ({
                tx_hash: hash, block_hash: block, block_height: 1, absolute_slot: slot, tx_block_index: index, valid_contract: true,
                inputs: [{ tx_hash: input.repeat(64), tx_index: 0 }], assets_minted: [], metadata: {},
                outputs: [{ tx_hash: hash, tx_index: 0, value: '1000000', payment_addr: { bech32: knownAddress },
                    datum_hash: null, inline_datum: null, asset_list: [{ policy_id: policyId, asset_name: `000643b0${name}`, quantity: '1' }] }]
            });
            mockedHelpers.fetchKoios.mockImplementation(async path => {
                if (path === 'block_txs') return [{ block_hash: 'next_block', tx_hash: 'tx_first' }, { block_hash: 'later_block', tx_hash: 'tx_second' }] as never;
                if (path === 'tx_info') return [detail('tx_first', 'next_block', 140, 0, 'a', '616c696365'),
                    detail('tx_second', 'later_block', 160, scenario === 'complete' ? 0 : undefined, 'b', '626f62')] as never;
                throw new Error(`Unexpected Koios endpoint: ${path}`);
            });
            await scannerModule.lambdaHandler({} as any, {} as any);
            const applied = scenario === 'complete' ? 2 : 1;
            expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).toHaveBeenCalledTimes(applied);
            expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes.mock.calls[0][0]).toEqual([expect.objectContaining({ id: 'tx_first#0' })]);
            expect(handlesRepo.removeUTxOs.mock.calls).toEqual(scenario === 'complete'
                ? [[['a'.repeat(64) + '#0']], [['b'.repeat(64) + '#0']]] : [[['a'.repeat(64) + '#0']]]);
            expect(store.recordScannedBlock.mock.calls).toEqual(scenario === 'complete'
                ? [[140, 'next_block'], [160, 'later_block']] : [[140, 'next_block']]);
            expect(handlesRepo.setMetrics.mock.calls.filter(([metrics]: [Record<string, unknown>]) => 'currentBlockHash' in metrics)
                .map(([metrics]: [Record<string, unknown>]) => [metrics.currentBlockHash, metrics.currentSlot])).toEqual(scenario === 'complete'
                ? [['next_block', 140], ['later_block', 160]] : [['next_block', 140]]);
            if (scenario === 'complete') expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes.mock.calls[1][0]).toEqual([expect.objectContaining({ id: 'tx_second#0' })]);
        });

        it.each([true, false])('characterizes Preview provider-block normal effects with explicit validity %s', async validity => {
            // Unsafe behavior characterization, not a desired contract: synthetic false validity currently reaches normal effects.
            // A validity-aware admission that holds false must replace the false-case assertions with hold assertions.
            const { handlesRepo, scannerModule, store } = setup();
            const actualHelpers = jest.requireActual<typeof helpers>('../utils/helpers');
            mockedHelpers.buildUTxOsFromKoiosTxs.mockImplementation(actualHelpers.buildUTxOsFromKoiosTxs);
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedHelpers.blockfrostApiCall.mockImplementation(async endpoint => endpoint === 'blocks/latest'
                ? { ok: true, json: async () => ({ hash: 'tip_hash', slot: 5000, height: 5000 }) } as never
                : { ok: true, status: 200 } as never);
            mockedHelpers.fetchPaginatedResults.mockResolvedValue([
                { hash: 'next_block', previous_block: 'start_hash', slot: 140, confirmations: 1, tx_count: 1 }
            ] as never);
            const policyId = Object.keys(HANDLE_POLICIES.preview)[0];
            const normalInput = 'a'.repeat(64);
            const collateralInput = 'b'.repeat(64);
            mockedHelpers.fetchKoios.mockImplementation(async path => {
                if (path === 'block_txs') return [{ block_hash: 'next_block', tx_hash: 'tx_first' }] as never;
                if (path === 'tx_info') return [{ tx_hash: 'tx_first', block_hash: 'next_block', block_height: 1,
                    absolute_slot: 140, tx_block_index: 0, valid_contract: validity,
                    inputs: [{ tx_hash: normalInput, tx_index: 0 }], collateral_inputs: [{ tx_hash: collateralInput, tx_index: 1 }],
                    outputs: [{ tx_hash: 'tx_first', tx_index: 0, value: '1000000', payment_addr: { bech32: knownAddress },
                        datum_hash: null, inline_datum: null, asset_list: [{ policy_id: policyId, asset_name: '000643b0616c696365', quantity: '1' }] }],
                    assets_minted: [], metadata: {} }] as never;
                throw new Error(`Unexpected Koios endpoint: ${path}`);
            });
            await scannerModule.lambdaHandler({} as any, {} as any);
            expect(handlesRepo.removeUTxOs).toHaveBeenCalledWith([`${normalInput}#0`]);
            expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).toHaveBeenCalledWith(
                [expect.objectContaining({ id: 'tx_first#0' })], expect.anything());
            expect(store.recordScannedBlock).toHaveBeenCalledWith(140, 'next_block');
            expect(handlesRepo.setMetrics).toHaveBeenCalledWith(expect.objectContaining({ currentBlockHash: 'next_block', currentSlot: 140 }));
        });

        it.each(['complete', 'chained', 'inline', 'empty-inline', 'unrelated', 'empty', 'short'])('Preview deep-gap requires all hash datums before publishing Handle outputs: %s', async scenario => {
            // Invariant: unresolved or hash-mismatched Handle datum bytes cannot be indexed or advance the block.
            // Returning an incomplete map without holding advances the cursor and indexes a datum-less Handle.
            const { handlesRepo, pipelineResponses, scannerModule, store } = setup();
            pipelineResponses.push([{ name: 'burned', amount: 1 }]);
            const actualHelpers = jest.requireActual<typeof helpers>('../utils/helpers');
            mockedHelpers.buildUTxOsFromKoiosTxs.mockImplementation(actualHelpers.buildUTxOsFromKoiosTxs);
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedHelpers.blockfrostApiCall.mockImplementation(async endpoint => endpoint === 'blocks/latest'
                ? { ok: true, json: async () => ({ hash: 'tip_hash', slot: 5000, height: 5000 }) } as never
                : { ok: true, status: 200 } as never);
            mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'next_block', previous_block: 'start_hash', slot: 140, confirmations: 1, tx_count: scenario === 'chained' ? 2 : 1 }] as never);
            const policyId = Object.keys(HANDLE_POLICIES.preview)[0];
            const datum1 = '923918e403bf43c34b4ef6b48eb2ee04babed17320d8d1b9ff9ad086e86f44ec';
            const datum2 = '8392f0c940435c06888f9bdb8c74a95dc69f156367d6a089cf008ae05caae01e';
            const output = (index: number, datumHash: string) => ({ tx_hash: 'tx_first', tx_index: index,
                value: '1000000', payment_addr: { bech32: knownAddress }, datum_hash: datumHash, inline_datum: null,
                asset_list: [{ policy_id: policyId, asset_name: `000643b0${index === 0 ? '616c696365' : '626f62'}`, quantity: '1' }] });
            const second = output(1, datum2);
            // Empty inline bytes hold even with a matching lookup: dropping the hash guard
            // would let the converter use that lookup and advance.
            if (scenario === 'inline' || scenario === 'empty-inline') second.inline_datum = { bytes: scenario === 'inline' ? 'd87a80' : '' } as never;
            if (scenario === 'unrelated') second.asset_list[0].policy_id = '0'.repeat(56);
            const paths: string[] = [];
            mockedHelpers.fetchKoios.mockImplementation(async path => {
                paths.push(path);
                if (path === 'block_txs') return [
                    { block_hash: 'next_block', tx_hash: 'tx_first' },
                    ...(scenario === 'chained' ? [{ block_hash: 'next_block', tx_hash: 'tx_second' }] : [])
                ] as never;
                if (path === 'tx_info') {
                    const first = { tx_hash: 'tx_first', block_hash: 'next_block', block_height: 1, absolute_slot: 140,
                        tx_block_index: 0, valid_contract: true, inputs: [{ tx_hash: 'spent', tx_index: 0 }],
                        outputs: scenario === 'chained' ? [output(0, datum1)] : [output(0, datum1), second],
                        assets_minted: [{ policy_id: policyId, asset_name: '000643b06275726e6564', quantity: '-1' }], metadata: {} };
                    const successor = { ...first, tx_hash: 'tx_second', tx_block_index: 1,
                        inputs: [{ tx_hash: 'tx_first', tx_index: 0 }], outputs: [{ ...second, tx_hash: 'tx_second' }], assets_minted: [] };
                    return (scenario === 'chained' ? [first, successor] : [first]) as never;
                }
                if (path === 'datum_info') return (scenario === 'empty' ? [] : [
                    { datum_hash: datum1, bytes: 'd87980' }, ...(['complete', 'chained', 'empty-inline'].includes(scenario) ? [{ datum_hash: datum2, bytes: 'd87a80' }] : [])
                ]) as never;
                throw new Error(`Unexpected Koios endpoint: ${path}`);
            });
            await scannerModule.lambdaHandler({} as any, {} as any);
            expect(paths).toEqual(['block_txs', 'tx_info', 'datum_info']);
            if (['complete', 'chained', 'inline', 'unrelated'].includes(scenario)) {
                const expected = scenario === 'chained' ? [expect.objectContaining({ id: 'tx_second#1', datum: 'd87a80' })]
                    : [expect.objectContaining({ id: 'tx_first#0', datum: 'd87980' })];
                if (scenario === 'complete' || scenario === 'inline') expected.push(expect.objectContaining({ id: 'tx_first#1', datum: 'd87a80' }));
                expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).toHaveBeenCalledWith(expect.arrayContaining(expected), expect.anything());
                expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes.mock.calls[0][0]).toHaveLength(['unrelated', 'chained'].includes(scenario) ? 1 : 2);
                if (scenario === 'chained') expect(handlesRepo.addMintDataFromUTxOs).toHaveBeenCalledWith(expect.arrayContaining([
                    expect.objectContaining({ id: 'tx_first#0', datum: 'd87980' }), expect.objectContaining({ id: 'tx_second#1', datum: 'd87a80' })
                ]));
                expect(handlesRepo.removeUTxOs).toHaveBeenCalledWith(scenario === 'chained' ? ['spent#0', 'tx_first#0'] : ['spent#0']);
                expect(handlesRepo.removeHandle).toHaveBeenCalledWith(expect.objectContaining({ name: 'burned' }));
                expect(store.recordHandleBurn).toHaveBeenCalledWith(140, 'next_block', 'burned');
                expect(store.recordScannedBlock).toHaveBeenCalledWith(140, 'next_block');
                expect(handlesRepo.setMetrics).toHaveBeenCalledWith(expect.objectContaining({ currentBlockHash: 'next_block', currentSlot: 140 }));
            } else {
                expect(handlesRepo.addMintDataFromUTxOs).not.toHaveBeenCalled();
                expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).not.toHaveBeenCalled();
                expect(handlesRepo.removeUTxOs).not.toHaveBeenCalled();
                expect(handlesRepo.removeHandle).not.toHaveBeenCalled();
                expect(store.recordHandleBurn).not.toHaveBeenCalled();
                expect(store.recordScannedBlock).not.toHaveBeenCalled();
                expect(handlesRepo.setMetrics.mock.calls.some(([metrics]: [Record<string, unknown>]) => 'currentBlockHash' in metrics || 'currentSlot' in metrics)).toBe(false);
                if (scenario === 'empty') {
                    // A repeated empty lookup stays held; a later complete lookup
                    // lets the same cursor resume without fabricating datum bytes.
                    await scannerModule.lambdaHandler({} as any, {} as any);
                    expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).not.toHaveBeenCalled();
                    expect(store.recordScannedBlock).not.toHaveBeenCalled();
                    expect(handlesRepo.setMetrics.mock.calls.some(([metrics]: [Record<string, unknown>]) => 'currentBlockHash' in metrics || 'currentSlot' in metrics)).toBe(false);
                    const previous = mockedHelpers.fetchKoios.getMockImplementation()!;
                    mockedHelpers.fetchKoios.mockImplementation(async (path, ...args) => path === 'datum_info'
                        ? [{ datum_hash: datum1, bytes: 'd87980' }, { datum_hash: datum2, bytes: 'd87a80' }] as never
                        : previous(path, ...args));
                    await scannerModule.lambdaHandler({} as any, {} as any);
                    expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).toHaveBeenCalledWith(expect.arrayContaining([
                        expect.objectContaining({ id: 'tx_first#0', datum: 'd87980' }),
                        expect.objectContaining({ id: 'tx_first#1', datum: 'd87a80' })
                    ]), expect.anything());
                    expect(store.recordScannedBlock).toHaveBeenCalledWith(140, 'next_block');
                    expect(handlesRepo.setMetrics).toHaveBeenCalledWith(expect.objectContaining({ currentBlockHash: 'next_block', currentSlot: 140 }));
                }
            }
        });

        it.each(['matching', 'mismatched', 'inline-matching', 'inline-mismatched', 'uppercase', 'malformed', 'duplicate-bad-first', 'duplicate-good-first', 'duplicate-identical', 'duplicate-hexcase', 'duplicate-hashcase', 'duplicate-odd-conflict'])('Preview Handle datum bytes must match their supplied hash: %s', async scenario => {
            // Invariant: conflicting nonempty preimages for one hash hold the affected chunk in either order.
            // Identical bytes, including different hex letter case, remain accepted.
            const { handlesRepo, scannerModule, store } = setup();
            const actualHelpers = jest.requireActual<typeof helpers>('../utils/helpers');
            const { datumHashMatches } = jest.requireActual<typeof import('./scannerDatumState')>('./scannerDatumState');
            mockedHelpers.buildUTxOsFromKoiosTxs.mockImplementation(actualHelpers.buildUTxOsFromKoiosTxs);
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedHelpers.blockfrostApiCall.mockImplementation(async endpoint => endpoint === 'blocks/latest'
                ? { ok: true, json: async () => ({ hash: 'tip_hash', slot: 5000, height: 5000 }) } as never
                : { ok: true, status: 200 } as never);
            mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'next_block', previous_block: 'start_hash', slot: 140, confirmations: 1, tx_count: 1 }] as never);
            const lowerHash = '923918e403bf43c34b4ef6b48eb2ee04babed17320d8d1b9ff9ad086e86f44ec';
            const hash = scenario === 'uppercase' ? lowerHash.toUpperCase() : lowerHash;
            const matches = ['matching', 'inline-matching', 'uppercase', 'duplicate-identical', 'duplicate-hexcase'].includes(scenario);
            const bytes = scenario === 'uppercase' ? 'D87980' : matches || scenario === 'duplicate-bad-first' ? 'd87980' : scenario === 'malformed' ? 'zz' : 'd87a80';
            expect(datumHashMatches(hash, bytes)).toBe(matches || scenario === 'duplicate-bad-first');
            const policyId = Object.keys(HANDLE_POLICIES.preview)[0];
            mockedHelpers.fetchKoios.mockImplementation(async path => {
                if (path === 'block_txs') return [{ block_hash: 'next_block', tx_hash: 'tx_first' }] as never;
                if (path === 'tx_info') return [{ tx_hash: 'tx_first', block_hash: 'next_block', block_height: 1,
                    absolute_slot: 140, tx_block_index: 0, valid_contract: true, inputs: [], assets_minted: [], metadata: {},
                    outputs: [{ tx_hash: 'tx_first', tx_index: 0, value: '1000000', payment_addr: { bech32: knownAddress },
                        datum_hash: hash, inline_datum: scenario.startsWith('inline-') ? { bytes } : null,
                        asset_list: [{ policy_id: policyId, asset_name: '000643b0616c696365', quantity: '1' }] }] }] as never;
                if (path === 'datum_info') {
                    if (scenario === 'duplicate-bad-first') return [{ datum_hash: hash, bytes: 'd87a80' }, { datum_hash: hash, bytes }] as never;
                    if (scenario === 'duplicate-good-first') return [{ datum_hash: hash, bytes: 'd87980' }, { datum_hash: hash, bytes }] as never;
                    if (scenario === 'duplicate-identical') return [{ datum_hash: hash, bytes }, { datum_hash: hash, bytes }] as never;
                    if (scenario === 'duplicate-hexcase') return [{ datum_hash: hash, bytes: bytes.toUpperCase() }, { datum_hash: hash, bytes }] as never;
                    if (scenario === 'duplicate-hashcase') return [{ datum_hash: hash.toUpperCase(), bytes: 'd87a80' }, { datum_hash: hash, bytes: 'd87980' }] as never;
                    if (scenario === 'duplicate-odd-conflict') return [{ datum_hash: hash, bytes: 'a' }, { datum_hash: hash, bytes: 'A' }] as never;
                    return [{ datum_hash: hash, bytes }] as never;
                }
                throw new Error(`Unexpected Koios endpoint: ${path}`);
            });
            await scannerModule.lambdaHandler({} as any, {} as any);
            if (matches) {
                expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).toHaveBeenCalledWith(
                    [expect.objectContaining({ id: 'tx_first#0', datum: bytes })], expect.anything());
                expect(store.recordScannedBlock).toHaveBeenCalledWith(140, 'next_block');
                expect(handlesRepo.setMetrics).toHaveBeenCalledWith(expect.objectContaining({ currentBlockHash: 'next_block', currentSlot: 140 }));
            } else {
                expect(handlesRepo.addMintDataFromUTxOs).not.toHaveBeenCalled();
                expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).not.toHaveBeenCalled();
                expect(handlesRepo.removeUTxOs).not.toHaveBeenCalled();
                expect(handlesRepo.removeHandle).not.toHaveBeenCalled();
                expect(store.recordHandleBurn).not.toHaveBeenCalled();
                expect(store.recordScannedBlock).not.toHaveBeenCalled();
                expect(handlesRepo.setMetrics.mock.calls.some(([metrics]: [Record<string, unknown>]) => 'currentBlockHash' in metrics || 'currentSlot' in metrics)).toBe(false);
                if (scenario.startsWith('duplicate-')) expect(mockedHelpers.fetchBlockfrostDatumCbor).not.toHaveBeenCalled();
            }
        });

        it('retains a completed block prefix when conflicting datum rows hold a later chunk', async () => {
            // Invariant: a contradiction holds its chunk, not already committed earlier chunks.
            // Removing conflict detection would apply and record the final block too.
            const { handlesRepo, scannerModule, store } = setup();
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedHelpers.blockfrostApiCall.mockImplementation(async endpoint => endpoint === 'blocks/latest'
                ? { ok: true, json: async () => ({ hash: 'tip_hash', slot: 5000, height: 5000 }) } as never
                : { ok: true, status: 200 } as never);
            const blocks = Array.from({ length: 31 }, (_, index) => ({ hash: `block_${index}`,
                previous_block: index ? `block_${index - 1}` : 'start_hash', slot: 140 + index,
                confirmations: 31 - index, tx_count: index === 30 ? 1 : 0 }));
            mockedHelpers.fetchPaginatedResults.mockResolvedValue(blocks as never);
            const hash = '923918e403bf43c34b4ef6b48eb2ee04babed17320d8d1b9ff9ad086e86f44ec';
            const policyId = Object.keys(HANDLE_POLICIES.preview)[0];
            mockedHelpers.fetchKoios.mockImplementation(async (path, _method, body) => {
                if (path === 'block_txs') return (JSON.parse(body ?? '{}')._block_hashes.includes('block_30')
                    ? [{ block_hash: 'block_30', tx_hash: 'tx_last' }] : []) as never;
                if (path === 'tx_info') return [{ tx_hash: 'tx_last', block_hash: 'block_30', block_height: 31,
                    absolute_slot: 170, tx_block_index: 0, valid_contract: true, inputs: [], assets_minted: [], metadata: {},
                    outputs: [{ tx_hash: 'tx_last', tx_index: 0, value: '1000000', payment_addr: { bech32: knownAddress },
                        datum_hash: hash, inline_datum: null, asset_list: [{ policy_id: policyId, asset_name: '000643b0616c696365', quantity: '1' }] }] }] as never;
                if (path === 'datum_info') return [{ datum_hash: hash, bytes: 'd87a80' }, { datum_hash: hash, bytes: 'd87980' }] as never;
                throw new Error(`Unexpected Koios endpoint: ${path}`);
            });
            await scannerModule.lambdaHandler({} as any, {} as any);
            expect(store.recordScannedBlock.mock.calls).toEqual(blocks.slice(0, 30).map(block => [block.slot, block.hash]));
            expect(handlesRepo.setMetrics.mock.calls.filter(([metrics]: [Record<string, unknown>]) => 'currentBlockHash' in metrics)
                .map(([metrics]: [Record<string, unknown>]) => [metrics.currentBlockHash, metrics.currentSlot]))
                .toEqual(blocks.slice(0, 30).map(block => [block.hash, block.slot]));
            expect(mockedHelpers.fetchBlockfrostDatumCbor).not.toHaveBeenCalled();
            expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).toHaveBeenCalledTimes(30);
            expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes.mock.calls.every(([utxos]: [Array<{ id: string }>]) =>
                utxos.every(utxo => utxo.id !== 'tx_last#0'))).toBe(true);
        });

        it.each(['conflict', 'transport-only'])('prioritizes a later in-flight datum contradiction over a transport failure: %s', async scenario => {
            // Invariant: a witnessed contradiction outranks a concurrent transport failure; transport-only still falls back.
            // Keeping only the first error invokes Blockfrost fallback in the conflict case.
            const { handlesRepo, scannerModule, store } = setup();
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedHelpers.blockfrostApiCall.mockImplementation(async endpoint => endpoint === 'blocks/latest'
                ? { ok: true, json: async () => ({ hash: 'tip_hash', slot: 5000, height: 5000 }) } as never
                : { ok: true, status: 200 } as never);
            mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'next_block', previous_block: 'start_hash', slot: 140, confirmations: 1, tx_count: 1 }] as never);
            const outputs = Array.from({ length: 50 }, (_, index) => ({ tx_hash: 'tx_first', tx_index: index,
                value: '1000000', payment_addr: { bech32: knownAddress }, datum_hash: (index + 1).toString(16).padStart(64, '0'),
                inline_datum: null, asset_list: [] }));
            let datumCalls = 0;
            let markSecondStarted!: () => void;
            const secondStarted = new Promise<void>(resolve => { markSecondStarted = resolve; });
            mockedHelpers.fetchKoios.mockImplementation(async path => {
                if (path === 'block_txs') return [{ block_hash: 'next_block', tx_hash: 'tx_first' }] as never;
                if (path === 'tx_info') return [{ tx_hash: 'tx_first', block_hash: 'next_block', block_height: 1,
                    absolute_slot: 140, tx_block_index: 0, valid_contract: true, inputs: [], outputs, assets_minted: [], metadata: {} }] as never;
                if (path === 'datum_info') {
                    if (++datumCalls === 1) { await secondStarted; throw new Error('synthetic provider failure'); }
                    markSecondStarted();
                    await new Promise(resolve => setTimeout(resolve, 10));
                    return (scenario === 'conflict'
                        ? [{ datum_hash: outputs[49].datum_hash, bytes: 'd87980' }, { datum_hash: outputs[49].datum_hash, bytes: 'd87a80' }]
                        : [{ datum_hash: outputs[49].datum_hash, bytes: 'd87980' }]) as never;
                }
                throw new Error(`Unexpected Koios endpoint: ${path}`);
            });
            await scannerModule.lambdaHandler({} as any, {} as any);
            expect(datumCalls).toBe(2);
            if (scenario === 'conflict') {
                expect(mockedHelpers.fetchBlockfrostDatumCbor).not.toHaveBeenCalled();
                expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).not.toHaveBeenCalled();
                expect(store.recordScannedBlock).not.toHaveBeenCalled();
                expect(handlesRepo.setMetrics.mock.calls.some(([metrics]: [Record<string, unknown>]) => 'currentBlockHash' in metrics || 'currentSlot' in metrics)).toBe(false);
            } else {
                expect(mockedHelpers.fetchBlockfrostDatumCbor).toHaveBeenCalledTimes(50);
                expect(store.recordScannedBlock).toHaveBeenCalledWith(140, 'next_block');
            }
        });

        it.each(['matching', 'later-mismatch', 'lookup-case', 'hash-field'])('Preview datum admission checks the fetched two-block chunk before applying it: %s', async scenario => {
            // Invariant: a bad or unresolved later Handle datum holds earlier effects in the same fetched chunk.
            // Moving the datum checks inside the block loop would let the first block's repository and cursor calls through.
            const { handlesRepo, scannerModule, store } = setup();
            const actualHelpers = jest.requireActual<typeof helpers>('../utils/helpers');
            mockedHelpers.buildUTxOsFromKoiosTxs.mockImplementation(actualHelpers.buildUTxOsFromKoiosTxs);
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedHelpers.blockfrostApiCall.mockImplementation(async endpoint => endpoint === 'blocks/latest'
                ? { ok: true, json: async () => ({ hash: 'tip_hash', slot: 5000, height: 5000 }) } as never
                : { ok: true, status: 200 } as never);
            mockedHelpers.fetchPaginatedResults.mockResolvedValue([
                { hash: 'next_block', previous_block: 'start_hash', slot: 140, confirmations: 2, tx_count: 1 },
                { hash: 'later_block', previous_block: 'next_block', slot: 160, confirmations: 1, tx_count: 1 }
            ] as never);
            const policyId = Object.keys(HANDLE_POLICIES.preview)[0];
            const hash1 = '923918e403bf43c34b4ef6b48eb2ee04babed17320d8d1b9ff9ad086e86f44ec';
            const hash2 = '8392f0c940435c06888f9bdb8c74a95dc69f156367d6a089cf008ae05caae01e';
            const detail = (id: string, block: string, slot: number, hash: string) => ({ tx_hash: id, block_hash: block,
                block_height: 1, absolute_slot: slot, tx_block_index: 0, valid_contract: true, inputs: [], assets_minted: [], metadata: {},
                outputs: [{ tx_hash: id, tx_index: 0, value: '1000000', payment_addr: { bech32: knownAddress },
                    datum_hash: hash, inline_datum: null, asset_list: [{ policy_id: policyId, asset_name: '000643b0616c696365', quantity: '1' }] }] });
            mockedHelpers.fetchKoios.mockImplementation(async path => {
                if (path === 'block_txs') return [{ block_hash: 'next_block', tx_hash: 'tx_first' }, { block_hash: 'later_block', tx_hash: 'tx_second' }] as never;
                if (path === 'tx_info') return [detail('tx_first', 'next_block', 140, hash1), detail('tx_second', 'later_block', 160, hash2)] as never;
                if (path === 'datum_info') return [{ datum_hash: hash1, bytes: 'd87980' }, scenario === 'hash-field'
                    ? { hash: hash2, bytes: 'd87a80' }
                    : { datum_hash: scenario === 'lookup-case' ? hash2.toUpperCase() : hash2,
                        bytes: scenario === 'later-mismatch' ? 'd87980' : 'd87a80' }] as never;
                throw new Error(`Unexpected Koios endpoint: ${path}`);
            });
            await scannerModule.lambdaHandler({} as any, {} as any);
            if (scenario === 'matching') {
                expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).toHaveBeenCalledWith([expect.objectContaining({ id: 'tx_first#0', datum: 'd87980' })], expect.anything());
                expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).toHaveBeenCalledWith([expect.objectContaining({ id: 'tx_second#0', datum: 'd87a80' })], expect.anything());
                expect(store.recordScannedBlock.mock.calls).toEqual([[140, 'next_block'], [160, 'later_block']]);
                expect(handlesRepo.setMetrics).toHaveBeenCalledWith(expect.objectContaining({ currentBlockHash: 'later_block', currentSlot: 160 }));
            } else {
                expect(handlesRepo.addMintDataFromUTxOs).not.toHaveBeenCalled();
                expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).not.toHaveBeenCalled();
                expect(handlesRepo.removeUTxOs).not.toHaveBeenCalled();
                expect(handlesRepo.removeHandle).not.toHaveBeenCalled();
                expect(store.recordHandleBurn).not.toHaveBeenCalled();
                expect(store.recordScannedBlock).not.toHaveBeenCalled();
                expect(handlesRepo.setMetrics.mock.calls.some(([metrics]: [Record<string, unknown>]) => 'currentBlockHash' in metrics || 'currentSlot' in metrics)).toBe(false);
            }
        });

        it.each(['complete', 'cursor-write-fails', 'ledger-write-fails'])('characterizes Preview publication when a write fails: %s', async scenario => {
            // Unsafe behavior characterization: output, cursor and ledger can diverge at the fake persistence boundary.
            // A real atomic publisher must replace the failure assertions with a coherent image and cursor.
            const { handlesRepo, scannerModule, store } = setup();
            const actualHelpers = jest.requireActual<typeof helpers>('../utils/helpers');
            mockedHelpers.buildUTxOsFromKoiosTxs.mockImplementation(actualHelpers.buildUTxOsFromKoiosTxs);
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedHelpers.blockfrostApiCall.mockImplementation(async endpoint => endpoint === 'blocks/latest'
                ? { ok: true, json: async () => ({ hash: 'tip_hash', slot: 5000, height: 5000 }) } as never
                : { ok: true, status: 200 } as never);
            mockedHelpers.fetchPaginatedResults.mockResolvedValue([
                { hash: 'next_block', previous_block: 'start_hash', slot: 140, confirmations: 1, tx_count: 1 }
            ] as never);
            const policyId = Object.keys(HANDLE_POLICIES.preview)[0];
            mockedHelpers.fetchKoios.mockImplementation(async path => {
                if (path === 'block_txs') return [{ block_hash: 'next_block', tx_hash: 'tx_first' }] as never;
                if (path === 'tx_info') return [{ tx_hash: 'tx_first', block_hash: 'next_block', block_height: 1,
                    absolute_slot: 140, tx_block_index: 0, valid_contract: true, inputs: [], assets_minted: [], metadata: {},
                    outputs: [{ tx_hash: 'tx_first', tx_index: 0, value: '1000000', payment_addr: { bech32: knownAddress },
                        datum_hash: null, inline_datum: null, asset_list: [{ policy_id: policyId, asset_name: '000643b0616c696365', quantity: '1' }] }] }] as never;
                throw new Error(`Unexpected Koios endpoint: ${path}`);
            });
            const visible = { outputIds: [] as string[], cursor: 'start_hash', ledger: [] as string[] };
            handlesRepo.addUTxOsWithMintDataAndUpdateIndexes.mockImplementation((utxos: { id: string }[]) => {
                visible.outputIds.push(...utxos.map(utxo => utxo.id));
            });
            handlesRepo.setMetrics.mockImplementation((metrics: { currentBlockHash?: string }) => {
                if (!metrics.currentBlockHash) return;
                if (scenario === 'cursor-write-fails') throw new Error('synthetic cursor write failure');
                visible.cursor = metrics.currentBlockHash;
            });
            store.recordScannedBlock.mockImplementation((_slot: number, hash: string) => {
                if (scenario === 'ledger-write-fails') throw new Error('synthetic ledger write failure');
                visible.ledger.push(hash);
            });
            if (scenario === 'cursor-write-fails') {
                await expect(scannerModule.lambdaHandler({} as any, {} as any)).rejects.toThrow('synthetic cursor write failure');
                expect(visible).toEqual({ outputIds: ['tx_first#0'], cursor: 'start_hash', ledger: [] });
            } else if (scenario === 'ledger-write-fails') {
                await expect(scannerModule.lambdaHandler({} as any, {} as any)).rejects.toThrow('synthetic ledger write failure');
                expect(visible).toEqual({ outputIds: ['tx_first#0'], cursor: 'next_block', ledger: [] });
            } else {
                await scannerModule.lambdaHandler({} as any, {} as any);
                expect(visible).toEqual({ outputIds: ['tx_first#0'], cursor: 'next_block', ledger: ['next_block'] });
            }
        });

        it.each(['empty-tip', 'empty-asset', 'failed-parent-collateral', 'missing-validity', 'unresolved-datum', 'mismatched-datum', 'inline-mismatch', 'inline-empty', 'matching-datum', 'inline-matching', 'duplicate-bad-first', 'duplicate-good-first', 'duplicate-identical', 'prior-match', 'prior-conflict', 'window-conflict'])('lambdaHandler checks Preview rewind at hosted provider boundary: %s', async scenario => {
            // These scenarios characterize which source contradictions currently stop rewind before selected repair calls.
            // An older-parent conflict is not currently checked; removing an existing check changes the asserted requests or repair calls.
            const { handlesRepo, pipelineResponses, scannerModule, store } = setup();
            const previousToken = process.env.KOIOS_API_BEARER_TOKEN;
            process.env.KOIOS_API_BEARER_TOKEN = 'fixture-only-token';
            try {
                const start = 'a'.repeat(64), head = 'b'.repeat(64), tip = 'c'.repeat(64);
                handlesRepo.getMetrics.mockReturnValue({ currentSlot: 130, currentBlockHash: start, utxoSchemaVersion: 1,
                    indexSchemaVersion: 1, lastMaxRollbackCheck: Date.now(), lockLambdas: LockedLambdaReason.UNLOCKED });
                mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
                mockedHelpers.blockfrostApiCall.mockImplementation(async endpoint => endpoint === `blocks/${start}`
                    ? { ok: false, status: 404 } as never
                    : { ok: true, status: 200, json: async () => ({ hash: tip, slot: 5000, height: 5000 }) } as never);
                mockedHelpers.fetchPaginatedResults.mockResolvedValue([
                    { hash: head, previous_block: 'd'.repeat(64), slot: 120, height: 4999 },
                    { hash: tip, previous_block: head, slot: 5000, height: 5000 }
                ] as never);
                store.getValuesFromOrderedSet.mockReturnValue(['orphan#0']);
                store.getScannedBlockHashesInRange.mockReturnValue(new Set([head]));
                pipelineResponses.push([buildUtxo({ id: 'orphan#0', slot: 130, blockHash: start, assetName: '616c696365' })], []);
                const requests: string[] = [];
                const parent = 'e'.repeat(64), datum = '923918e403bf43c34b4ef6b48eb2ee04babed17320d8d1b9ff9ad086e86f44ec';
                const priorParent = scenario.startsWith('prior-');
                const parentHeight = priorParent ? 4998 : 4999;
                const parentSlot = priorParent ? 110 : 120;
                const parentBlock = scenario === 'prior-match' ? 'd'.repeat(64)
                    : ['prior-conflict', 'window-conflict'].includes(scenario) ? 'f'.repeat(64) : head;
                const actualHelpers = jest.requireActual<typeof helpers>('../utils/helpers');
                mockedHelpers.buildUTxOsFromKoiosTxs.mockImplementation(actualHelpers.buildUTxOsFromKoiosTxs);
                mockedGetHandleNameFromAssetName.mockImplementation(jest.requireActual<typeof import('../services/ogmios/utils')>('../services/ogmios/utils').getHandleNameFromAssetName);
                Object.assign(handlesRepo, { buildMintDataFromUTxOs: jest.fn().mockReturnValue(new Map([['alice', [{ txHash: parent, created_slot: 120, metadata: {} }]]])),
                    removeHandleProjection: jest.fn() });
                Object.assign(store, { rewindScannedBlocks: jest.fn(), addValueToIndexedSet: jest.fn() });
                pipelineResponses.push([new Set()], [new Set()]);
                let ownerAsset: { policy_id: string; asset_name: string; quantity: string } | undefined;
                global.fetch = jest.fn(async (input, init) => {
                    const url = new URL(String(input));
                    requests.push(`${url.host}${url.pathname}`);
                    if (url.host !== 'preview.koios.rest') throw new Error('Unexpected test host');
                    let rows: any[];
                    if (url.pathname === '/api/v1/tip') rows = scenario === 'empty-tip' ? [] : [{ hash: tip, abs_slot: 5000, block_no: 5000 }];
                    else if (url.pathname === '/api/v1/asset_utxos') {
                        if (scenario === 'empty-asset' || ownerAsset) rows = [];
                        else {
                            const [[policy_id, asset_name]] = JSON.parse(String(init?.body))._asset_list;
                            ownerAsset = { policy_id, asset_name, quantity: '1' };
                            rows = [{ tx_hash: parent, tx_index: 0, block_height: parentHeight, address: knownAddress, value: '1000000', is_spent: false, asset_list: [ownerAsset] }];
                        }
                    } else if (url.pathname === '/api/v1/tx_info') {
                        const tx: Record<string, unknown> = { tx_hash: parent, block_hash: parentBlock, block_height: parentHeight, absolute_slot: parentSlot,
                            valid_contract: scenario !== 'failed-parent-collateral',
                            inputs: scenario === 'failed-parent-collateral' ? [{ tx_hash: '1'.repeat(64), tx_index: 0 }] : [],
                            reference_inputs: [], assets_minted: [], metadata: {},
                            outputs: [{ tx_hash: parent, tx_index: 0, value: '1000000', payment_addr: { bech32: knownAddress },
                                asset_list: [ownerAsset], datum_hash: datum, inline_datum: scenario.startsWith('inline-')
                                    ? { bytes: scenario === 'inline-matching' ? 'd87980' : scenario === 'inline-empty' ? '' : 'd87a80' } : null }] };
                        if (scenario === 'missing-validity') delete tx.valid_contract;
                        rows = [tx];
                    } else if (url.pathname === '/api/v1/datum_info') {
                        if (scenario === 'unresolved-datum') rows = [];
                        else if (scenario === 'duplicate-bad-first') rows = [{ datum_hash: datum, bytes: 'd87a80' }, { datum_hash: datum, bytes: 'd87980' }];
                        else if (scenario === 'duplicate-good-first') rows = [{ datum_hash: datum, bytes: 'd87980' }, { datum_hash: datum, bytes: 'd87a80' }];
                        else if (scenario === 'duplicate-identical') rows = [{ datum_hash: datum, bytes: 'd87980' }, { datum_hash: datum, bytes: 'd87980' }];
                        else rows = [{ datum_hash: datum, bytes: ['matching-datum', 'inline-empty', 'prior-match', 'prior-conflict'].includes(scenario) ? 'd87980' : 'd87a80' }];
                    }
                    else throw new Error('Unexpected test endpoint');
                    return new Response(JSON.stringify(rows), { status: 200, headers: { 'content-range': rows.length ? `0-${rows.length - 1}/${rows.length}` : '*/0' } });
                });
                // The prior-parent cases characterize today's conditional gap using synthetic provider rows,
                // not a feasible or authenticated history; both currently reach mocked repair.
                const matches = ['matching-datum', 'inline-matching', 'duplicate-identical', 'prior-match', 'prior-conflict'].includes(scenario);
                const expected = scenario === 'empty-tip' ? 'Koios and canonical tip differ'
                    : scenario === 'empty-asset' ? 'current absence does not prove predecessor absence'
                    : scenario === 'unresolved-datum' ? 'did not resolve'
                    : ['mismatched-datum', 'inline-mismatch', 'inline-empty'].includes(scenario) ? 'datum bytes do not match'
                    : ['duplicate-bad-first', 'duplicate-good-first'].includes(scenario) ? 'conflicting datum bytes'
                    : 'output did not match an applied canonical parent';
                if (matches) await scannerModule.lambdaHandler({} as any, {} as any);
                else await expect(scannerModule.lambdaHandler({} as any, {} as any)).rejects.toThrow(expected);
                expect(requests[0]).toBe('preview.koios.rest/api/v1/tip');
                expect(requests.includes('preview.koios.rest/api/v1/asset_utxos')).toBe(scenario !== 'empty-tip');
                expect(requests.includes('preview.koios.rest/api/v1/tx_info')).toBe(!['empty-tip', 'empty-asset'].includes(scenario));
                expect(requests.includes('preview.koios.rest/api/v1/datum_info')).toBe(['unresolved-datum', 'mismatched-datum', 'matching-datum', 'inline-empty', 'duplicate-bad-first', 'duplicate-good-first', 'duplicate-identical', 'prior-match', 'prior-conflict'].includes(scenario));
                if (matches) {
                    expect(handlesRepo.removeUTxO).toHaveBeenCalledWith('orphan#0');
                    expect(handlesRepo.addUTxO).toHaveBeenCalledWith(expect.objectContaining({ id: `${parent}#0`, slot: parentSlot, datum: 'd87980' }));
                    expect(handlesRepo.setMetrics).toHaveBeenCalledWith(expect.objectContaining({ currentBlockHash: head, currentSlot: 120 }));
                    return;
                }
                expect((handlesRepo as any).removeHandleProjection).not.toHaveBeenCalled();
                expect((store as any).addValueToIndexedSet).not.toHaveBeenCalled();
                expect((store as any).rewindScannedBlocks).not.toHaveBeenCalled();
                expect(handlesRepo.removeUTxO).not.toHaveBeenCalled();
                expect(handlesRepo.removeUTxOs).not.toHaveBeenCalled();
                expect(handlesRepo.addUTxO).not.toHaveBeenCalled();
                expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).not.toHaveBeenCalled();
                expect(handlesRepo.setMetrics.mock.calls.some(([metrics]: [Record<string, unknown>]) => 'currentBlockHash' in metrics || 'currentSlot' in metrics)).toBe(false);
                expect(store.recordScannedBlock).not.toHaveBeenCalled();
            } finally {
                if (previousToken === undefined) delete process.env.KOIOS_API_BEARER_TOKEN;
                else process.env.KOIOS_API_BEARER_TOKEN = previousToken;
            }
        });

        it('applies a complete block and detects a pure burn directly from transaction mint data', async () => {
            // Invariant: the selected Demeter path updates outputs, spent inputs, burns, metrics, and scanned-block history in one ordered block commit.
            // Failure caught: deriving burns only from tracked outputs would miss this pure burn because the burned asset has no output.
            const { handlesRepo, pipelineResponses, scannerModule, store } = setup();
            const trackedPolicy = 'f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a';
            const builtUtxo = buildUtxo({ id: 'new_tx#0', slot: 150, blockHash: 'demeter_block', assetName: 'new-handle' });
            const burnedHandle = { name: 'burned-handle', amount: 1 };
            pipelineResponses.push([burnedHandle]);
            mockedHelpers.buildUTxOsFromKoiosTxs.mockReturnValue([builtUtxo] as never);
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedHelpers.blockfrostApiCall.mockResolvedValue({ ok: true, status: 200, json: async () => ({ slot: 170, hash: 'demeter_tip', height: 99 }) } as never);
            mockedDemeter.scanDemeterBlocks.mockImplementationOnce(async (start, policies, _timeout, onBlock) => {
                expect(start).toEqual({ slot: 130, hash: 'start_hash' });
                expect(policies).toContain(trackedPolicy);
                const tip = { slot: 170, hash: 'demeter_tip' };
                await onBlock({
                    ref: { slot: 150, hash: 'demeter_block', height: 99 },
                    transactions: [{
                        block_hash: 'demeter_block', block_height: 99, absolute_slot: 150,
                        reference_inputs: [], outputs: [], inputs: [{ tx_hash: 'spent_tx', tx_index: 4 }],
                        tx_hash: 'new_tx',
                        assets_minted: [{ decimals: 0, quantity: '-1', policy_id: trackedPolicy, asset_name: '6275726e65642d68616e646c65', fingerprint: '' }],
                        metadata: {}
                    }]
                }, tip);
                return tip;
            });
            mockedGetHandleNameFromAssetName.mockReturnValue({
                name: 'burned-handle', ownerTokenHex: '', isCip67: false, assetLabel: null
            });

            await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();

            expect(mockedHelpers.fetchPaginatedResults).not.toHaveBeenCalled();
            expect(handlesRepo.removeHandle).toHaveBeenCalledWith(burnedHandle);
            expect(store.getHashFromIndex).toHaveBeenCalledWith(IndexNames.HANDLE, 'burned-handle');
            expect(store.recordHandleBurn).toHaveBeenCalledWith(150, 'demeter_block', 'burned-handle');
            expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).toHaveBeenCalledWith([builtUtxo], expect.anything());
            expect(handlesRepo.removeUTxOs).toHaveBeenCalledWith(['spent_tx#4']);
            expect(handlesRepo.setMetrics).toHaveBeenCalledWith({
                currentSlot: 150,
                currentBlockHash: 'demeter_block',
                tipBlockHash: 'demeter_tip',
                lastSlot: 170
            });
            expect(store.recordScannedBlock).toHaveBeenCalledWith(150, 'demeter_block');
        });

        it('refuses a reversed same-block transaction chain before publishing any block effects', async () => {
            // Invariant: a dependent transaction cannot be applied before its same-block input exists.
            // Negative control: removing the dependency check reaches the mock index and cursor writes below.
            const { handlesRepo, scannerModule, store } = setup();
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedHelpers.blockfrostApiCall.mockResolvedValue({ ok: true, status: 200, json: async () => ({ slot: 170, hash: 'demeter_tip', height: 99 }) } as never);
            mockedDemeter.scanDemeterBlocks.mockImplementationOnce(async (_start, _policies, _timeout, onBlock) => {
                const common = { block_hash: 'demeter_block', block_height: 99, absolute_slot: 150, reference_inputs: [], outputs: [], assets_minted: [], metadata: {} };
                await onBlock({ ref: { slot: 150, hash: 'demeter_block', height: 99 }, transactions: [
                    { ...common, tx_hash: 'second', inputs: [{ tx_hash: 'first', tx_index: 0 }] },
                    { ...common, tx_hash: 'first', inputs: [] }
                ] }, { slot: 170, hash: 'demeter_tip' });
                return { slot: 170, hash: 'demeter_tip' };
            });
            await expect(scannerModule.Internal.scan()).rejects.toThrow('dependency is out of order');
            expect(handlesRepo.addMintDataFromUTxOs).not.toHaveBeenCalled();
            expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).not.toHaveBeenCalled();
            expect(handlesRepo.removeUTxOs).not.toHaveBeenCalled();
            expect(store.recordScannedBlock).not.toHaveBeenCalled();
            expect(handlesRepo.setMetrics).not.toHaveBeenCalledWith(expect.objectContaining({ currentBlockHash: 'demeter_block' }));
        });

        it('rewinds an orphaned resume point to the canonical predecessor across a deep gap', async () => {
            // Invariant: a cursor on a rolled-back fork recovers instead of retrying forever.
            // Failure caught: preprod persisted block 6a998afe… (slot 134275878), the fork was rolled back,
            // Demeter cancelled every WatchTx on that intersect, and the scanner stalled 3.8 days.
            // Negative controls: without the canonical check the stream error escapes as a bootstrap failure;
            // with the fixed 2160-block window, blocks/<tip-2160>/next starts above slot 130 and nothing rewinds.
            const { handlesRepo, scannerModule, store } = setup();
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedDemeter.scanDemeterBlocks.mockRejectedValueOnce(new Error('[canceled] http/2 stream closed with error code CANCEL (0x8)'));
            // Tip is ~16k blocks (330k slots) past the cursor at slot 130.
            mockedHelpers.blockfrostApiCall.mockImplementation(async (endpoint: string) => {
                if (endpoint === 'blocks/start_hash') return { ok: false, status: 404, json: async () => ({}) } as never;
                if (endpoint === 'blocks/latest') return { ok: true, status: 200, json: async () => ({ slot: 330130, height: 60000, hash: 'tip_hash' }) } as never;
                return { ok: true, status: 200, json: async () => ({}) } as never;
            });
            store.getValuesFromOrderedSet.mockReturnValue([]);
            mockedHelpers.fetchPaginatedResults.mockImplementation(async (endpoint: string) =>
                (endpoint === `blocks/${60000 - 24750}/next` ? [{ hash: 'canonical_before', slot: 120 }, { hash: 'after', slot: 400 }] : []) as never
            );

            await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();

            expect(mockedHelpers.fetchPaginatedResults).toHaveBeenCalledWith(`blocks/${60000 - 24750}/next`, Infinity, { minIntervalMs: 0, beforeStart: expect.any(Function) });
            expect(handlesRepo.setMetrics).toHaveBeenCalledWith(expect.objectContaining({ currentBlockHash: 'canonical_before', currentSlot: 120 }));
        });

        it('catches a far-behind cursor up through the provider block scan instead of Demeter', async () => {
            // Invariant: a box that was offline for days resumes scanning.
            // Failure caught (SFO preview, 2026-10-11): Demeter WatchTx from a ~58h-old intersect sat silent
            // ~100s and was cancelled on every run, so the index never moved again.
            // Negative control: route every Demeter-enabled scan to scanDemeterBlocks and the block-scan
            // expectations fail (fetchPaginatedResults is never called).
            const { scannerModule } = setup();
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedHelpers.blockfrostApiCall.mockImplementation(async (endpoint: string) => {
                if (endpoint === 'blocks/latest') return { ok: true, status: 200, json: async () => ({ slot: 130 + 209_000, height: 60000, hash: 'tip_hash' }) } as never;
                return { ok: true, status: 200, json: async () => ({ slot: 130, height: 52000, hash: 'start_hash' }) } as never;
            });
            mockedHelpers.fetchPaginatedResults.mockResolvedValue([] as never);

            await scannerModule.Internal.scan().catch(() => undefined);

            expect(mockedDemeter.scanDemeterBlocks).not.toHaveBeenCalled();
            expect(mockedHelpers.fetchPaginatedResults).toHaveBeenCalledWith('blocks/start_hash/next', expect.any(Number), { minIntervalMs: 0, beforeStart: expect.any(Function) });
        });

        it.each([
            ['regressed slot', [{ hash: 'b', slot: 129, previous_block: 'start_hash', confirmations: 2 }]],
            ['repeated hash', [{ hash: 'b', slot: 140, previous_block: 'start_hash', confirmations: 2 }, { hash: 'b', slot: 150, previous_block: 'b', confirmations: 1 }]],
            ['unsafe slot', [{ hash: 'b', slot: Number.MAX_SAFE_INTEGER + 1, previous_block: 'start_hash', confirmations: 2 }]]
        ])('rejects a catchup successor with %s before fetching or applying transactions', async (_label, blocks) => {
            // Invariant: catchup never advances over a repeated identity or non-increasing/imprecise slot.
            // Removing the corresponding continuity check reaches transaction fetching and block writes.
            const { scannerModule, handlesRepo, store } = setup();
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedHelpers.blockfrostApiCall.mockImplementation(async (endpoint: string) => endpoint === 'blocks/latest'
                ? { ok: true, status: 200, json: async () => ({ slot: 300000, height: 60000, hash: 'tip' }) } as never
                : { ok: true, status: 200, json: async () => ({ slot: 130, height: 50000, hash: 'start_hash' }) } as never);
            mockedHelpers.fetchPaginatedResults.mockResolvedValue(blocks as never);
            await expect(scannerModule.Internal.scan()).resolves.toBe(false);
            expect(mockedHelpers.fetchKoios).not.toHaveBeenCalled();
            expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).not.toHaveBeenCalled();
            expect(store.recordScannedBlock).not.toHaveBeenCalled();
            expect(handlesRepo.setMetrics).not.toHaveBeenCalledWith(expect.objectContaining({ currentBlockHash: 'b' }));
        });

        it.each([
            ['complete indexed details', 0, 1, true],
            ['duplicate indexes', 0, 0, false],
            ['missing index', 0, undefined, false]
        ])('admits only %s to the catchup effect path', async (_label, firstIndex, secondIndex, admitted) => {
            // Invariant: complete block membership and unique chain indexes precede catchup effects.
            // Removing sorting or index validation reverses the admitted inputs or publishes an invalid block.
            const { scannerModule, handlesRepo, store } = setup();
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedHelpers.blockfrostApiCall.mockImplementation(async (endpoint: string) => endpoint === 'blocks/latest'
                ? { ok: true, status: 200, json: async () => ({ slot: 300000, height: 60000, hash: 'tip' }) } as never
                : { ok: true, status: 200, json: async () => ({ slot: 130, height: 50000, hash: 'start_hash' }) } as never);
            mockedHelpers.fetchPaginatedResults.mockResolvedValue([{ hash: 'b', slot: 140, previous_block: 'start_hash', confirmations: 1, tx_count: 2 }] as never);
            const common = { block_hash: 'b', block_height: 1, valid_contract: true, absolute_slot: 140, reference_inputs: [], outputs: [], assets_minted: [], metadata: {} };
            mockedHelpers.fetchKoios.mockImplementation(async (path: string) => {
                if (path === 'block_txs') return [{ block_hash: 'b', tx_hash: 'first' }, { block_hash: 'b', tx_hash: 'second' }] as never;
                if (path === 'tx_info') return [
                    { ...common, tx_hash: 'second', tx_block_index: secondIndex, inputs: [{ tx_hash: 'first', tx_index: 0 }] },
                    { ...common, tx_hash: 'first', tx_block_index: firstIndex, inputs: [] }
                ] as never;
                return [] as never;
            });
            const result = await scannerModule.Internal.scan();
            if (admitted) {
                const calls = mockedHelpers.buildUTxOsFromKoiosTxs.mock.calls;
                expect(calls.at(-1)?.[0].map((item: KoiosTxInfo) => item.tx_hash)).toEqual(['first', 'second']);
                expect(store.recordScannedBlock).toHaveBeenCalledWith(140, 'b');
            } else {
                expect(result).toBe(false);
                expect(store.recordScannedBlock).not.toHaveBeenCalled();
                expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).not.toHaveBeenCalled();
            }
        });

        it('keeps a near-tip cursor on Demeter', async () => {
            // Failure caught: routing every Demeter scan to the slower provider block scan.
            const { scannerModule } = setup();
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedDemeter.scanDemeterBlocks.mockReset().mockResolvedValueOnce({ slot: 400, hash: 'tip_hash' });
            mockedHelpers.blockfrostApiCall.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ slot: 400, height: 5000, hash: 'tip_hash' }) }) as never);

            await expect(scannerModule.Internal.scan()).resolves.toBeUndefined();

            expect(mockedDemeter.scanDemeterBlocks).toHaveBeenCalledTimes(1);
            expect(mockedHelpers.fetchPaginatedResults).not.toHaveBeenCalled();
        });

        it('does not write or probe for rollback when filtered source proof is unavailable', async () => {
            // Invariant: unproven filtered input holds the current projection and does not trigger canonical recovery.
            // Removing the proof-error bypass causes an additional blocks/start_hash provider request.
            const { handlesRepo, scannerModule, store } = setup();
            const error = new mockedDemeter.DemeterSourceProofError();
            const pendingKey = getApiMptRebuildPendingKey();
            store.redisClientCall('set', pendingKey, '1');
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedDemeter.scanDemeterBlocks.mockRejectedValueOnce(error);
            mockedHelpers.blockfrostApiCall.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ slot: 400, height: 5000, hash: 'tip_hash' }) }) as never);
            await expect(scannerModule.Internal.scan()).resolves.toBe(false);
            // The hold does not abandon an existing root-rebuild obligation or the scan lock.
            expect(store.setMptRootHash).toHaveBeenCalledTimes(1);
            expect(store.redisClientCall('get', pendingKey)).toBeUndefined();
            expect(handlesRepo.setMetrics).toHaveBeenCalledWith({ lockLambdas: LockedLambdaReason.UNLOCKED });
            expect(mockedHelpers.blockfrostApiCall).not.toHaveBeenCalledWith('blocks/start_hash', expect.anything());
            expect(store.recordScannedBlock).not.toHaveBeenCalled();
            expect(handlesRepo.addUTxOsWithMintDataAndUpdateIndexes).not.toHaveBeenCalled();
            expect(handlesRepo.removeUTxOs).not.toHaveBeenCalled();
            expect(handlesRepo.setMetrics).not.toHaveBeenCalledWith(expect.objectContaining({ currentBlockHash: expect.not.stringMatching(/^start_hash$/) }));
        });

        it('does not treat a stream error on a canonical resume point as a rollback', async () => {
            // Failure caught: rewinding on every transient Demeter error would discard valid progress.
            const { handlesRepo, scannerModule } = setup();
            mockedDemeter.isDemeterScannerEnabled.mockReturnValue(true);
            mockedDemeter.scanDemeterBlocks.mockRejectedValueOnce(new Error('[canceled] http/2 stream closed with error code CANCEL (0x8)'));
            mockedHelpers.blockfrostApiCall.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ slot: 130, height: 5000, hash: 'start_hash' }) }) as never);

            await scannerModule.Internal.scan().catch(() => undefined);

            expect(mockedHelpers.fetchPaginatedResults).not.toHaveBeenCalled();
            expect(handlesRepo.setMetrics).not.toHaveBeenCalledWith(expect.objectContaining({ currentBlockHash: expect.not.stringMatching(/^start_hash$/) }));
        });
    });
});
