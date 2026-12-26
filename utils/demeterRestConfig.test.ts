import type * as Helpers from './helpers';
import type * as Verification from './snapshotVerification';

// Preprod must read every Blockfrost-compatible path from Demeter; only the network is faked here.
const DEMETER = 'https://cardano-preprod.blockfrost-m1.dmtr.host';
const policy = 'f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a';
const originalFetch = global.fetch;
const epoch = 1_000_000;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

const load = (network = 'preprod') => {
    let helpers!: typeof Helpers;
    let verification!: typeof Verification;
    process.env.NETWORK = network;
    jest.isolateModules(() => {
        helpers = require('./helpers');
        verification = require('./snapshotVerification');
    });
    return { ...helpers, ...verification };
};

beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, DEMETER_BLOCKFROST_API_KEY: 'rest-key', BLOCKFROST_API_KEY: 'hosted-key', BLOCKFROST_API_KEY_LOW: 'hosted-low-key' });
});
afterEach(() => { global.fetch = originalFetch; jest.useRealTimers(); jest.restoreAllMocks(); });

// Invariant: tip, paging, block tx, tx, script, datum and MPT probe reads all go to Demeter with the REST key.
// Failure caught: any one Preprod path still dispatching to blockfrost.io or sending the hosted key.
// Negative control: without the Preprod branch in blockfrostApiCall every recorded URL is blockfrost.io.
it('sends every Preprod REST path to Demeter and none to blockfrost.io', async () => {
    const requests: { url: string; key: unknown }[] = [];
    global.fetch = jest.fn(async (input: unknown, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.hostname.endsWith('.koios.rest')) return json({ message: 'fixture Koios outage' }, 400);
        const headers = init?.headers as Record<string, string>;
        requests.push({ url: String(input), key: headers.project_id ?? headers['dmtr-api-key'] });
        const path = url.pathname;
        if (path.endsWith('/txs/tx1/utxos')) return json({ inputs: [], outputs: [{ output_index: 0, address: 'addr_test1', amount: [{ unit: 'lovelace', quantity: '1' }, { unit: `${policy}00`, quantity: '1' }], reference_script_hash: 'script1' }] });
        if (path.endsWith('/txs/tx1/metadata')) return json([]);
        if (path.endsWith('/txs/tx1')) return json({ block: 'b', block_height: 1, slot: 2, asset_mint_or_burn_count: 1 });
        if (path.endsWith('/txs')) return json(['tx1']);
        if (path.endsWith('/scripts/script1/cbor')) return json({ cbor: 'aa' });
        if (path.endsWith('/scripts/script1')) return json({ type: 'plutusV3' });
        if (path.endsWith('/cbor')) return json({ cbor: 'bb' });
        if (path.endsWith('/addresses') && path.startsWith('/assets/')) return json([{ address: 'addr_test1' }]);
        // d8799f5820<32 bytes>ff: constructor 0 holding the minting-data root.
        if (path.startsWith('/addresses/')) return json([{ inline_datum: `d8799f5820${'ab'.repeat(32)}ff` }]);
        return json({ slot: 42, height: 3, hash: 'h' });
    }) as typeof fetch;
    const api = load();

    expect(await (await api.blockfrostApiCall('blocks/latest')).json()).toEqual({ slot: 42, height: 3, hash: 'h' });
    await api.fetchPaginatedResults('blocks/h/next');
    expect(await api.fetchBlockfrostTxHashes(['b'])).toEqual([{ block_hash: 'b', tx_hash: 'tx1' }]);
    expect((await api.fetchBlockfrostTxInfo('tx1')).outputs[0].reference_script).toEqual({ bytes: 'aa', type: 'plutusV3' });
    expect(await api.fetchBlockfrostDatumCbor('d1')).toBe('bb');
    expect(await api.probeProviderMptRootHash()).toEqual({ provider: 'blockfrost', rootHash: 'ab'.repeat(32), tipSlot: 42 });

    expect(requests.filter((request) => !request.url.startsWith(`${DEMETER}/`) || request.key !== 'rest-key')).toEqual([]);
    expect(requests.map((request) => new URL(request.url).pathname.replace(/\/(assets|addresses)\/[^/]+/, '/$1/*').replace(/utxos\/[0-9a-f]+$/, 'utxos/*')).sort()).toEqual([
        '/blocks/latest', '/blocks/h/next', '/blocks/b/txs', '/txs/tx1', '/txs/tx1/utxos', '/scripts/script1/cbor', '/scripts/script1', '/txs/tx1/metadata',
        '/scripts/datum/d1/cbor', '/assets/*/addresses', '/blocks/latest', '/addresses/*/utxos/*'
    ].sort());
});

// Preprod returns a complete page set or an error; removing the guard makes a late 404 resolve to [].
it.each(['blocks/abc/txs', 'blocks/abc/next', 'blocks/123/next'])('rejects Preprod late 404s for %s while retaining normal endings', async (path) => {
    const api = load();
    const first = Array.from({ length: 100 }, (_, i) => `item-${i}`);
    global.fetch = jest.fn().mockResolvedValueOnce(json(first)).mockResolvedValueOnce(json([], 404)) as typeof fetch;
    await expect(api.fetchPaginatedResults(path)).rejects.toThrow('page 2, HTTP 404');
    global.fetch = jest.fn().mockResolvedValueOnce(json(first)).mockResolvedValueOnce(json([])) as typeof fetch;
    await expect(api.fetchPaginatedResults(path)).resolves.toEqual(first);
    global.fetch = jest.fn().mockResolvedValue(json([], 404)) as typeof fetch;
    await expect(api.fetchPaginatedResults(path)).resolves.toEqual([]);
});

// Invariant: Preview and Mainnet keep this branch's existing hosted routing and credential.
// Failure caught: the Preprod change leaking to another network.
it.each(['preview', 'mainnet'])('leaves %s routing unchanged', async (network) => {
    global.fetch = jest.fn(async () => json({})) as typeof fetch;
    await load(network).blockfrostApiCall('blocks/latest');
    expect(global.fetch).toHaveBeenCalledWith(`https://cardano-${network}.blockfrost.io/api/v0/blocks/latest`, expect.objectContaining({ headers: { 'Content-Type': 'application/json', project_id: 'hosted-key' } }));
});

// Invariant: without the Demeter REST key Preprod dispatches nothing, even with a hosted key present.
// Failure caught: falling back to blockfrost.io, or treating the absent key as "not found".
it.each([undefined, '', '   '])('fails closed when the Preprod key is %j', async (key) => {
    if (key === undefined) delete process.env.DEMETER_BLOCKFROST_API_KEY; else process.env.DEMETER_BLOCKFROST_API_KEY = key;
    global.fetch = jest.fn(async () => json([])) as typeof fetch;
    const api = load();
    await expect(api.blockfrostApiCall('blocks/latest')).rejects.toThrow('DEMETER_BLOCKFROST_API_KEY is required for Preprod');
    await expect(api.fetchPaginatedResults('blocks/h/next')).rejects.toThrow('DEMETER_BLOCKFROST_API_KEY is required for Preprod');
    await expect(api.fetchBlockfrostDatumCbor('d')).rejects.toThrow('DEMETER_BLOCKFROST_API_KEY is required for Preprod');
    expect(global.fetch).not.toHaveBeenCalled();
});

// Invariant: a stated Demeter wait blocks every caller's next dispatch until it ends, or rejects a caller that cannot wait that long.
// Failure caught: a second request inside a 429 or exhausted-quota window on the key shared with other apps.
// Negative control: a limiter that ignores the response headers dispatches the second call at once.
it.each([
    ['429 Retry-After', 429, { 'Retry-After': '3600' }],
    ['429 Retry-After date', 429, { 'Retry-After': new Date(epoch + 3_600_000).toUTCString() }],
    ['exhausted quota', 200, { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': `${(epoch + 3_600_000) / 1000}` }]
] as [string, number, Record<string, string>][])('honors %s with no early second dispatch', async (_label, status, headers) => {
    jest.useFakeTimers({ now: epoch });
    const starts: number[] = [];
    global.fetch = jest.fn(async () => { starts.push(Date.now()); return json([], status, starts.length === 1 ? headers : {}); }) as typeof fetch;
    const api = load();
    await api.blockfrostApiCall('blocks/latest');

    const budget = { beforeStart: (earliest = Date.now()) => { if (earliest >= epoch + 240_000) throw new Error('over budget'); } };
    await expect(api.blockfrostApiCall('blocks/h', budget)).rejects.toThrow('over budget');
    const later = api.blockfrostApiCall('blocks/latest');
    await jest.advanceTimersByTimeAsync(3_599_000 - 1);
    expect(starts).toEqual([epoch]);
    await jest.advanceTimersByTimeAsync(1_001);
    await later;
    expect(starts).toHaveLength(2);
    expect(starts[1]).toBeGreaterThanOrEqual(epoch + 3_599_000);
});
