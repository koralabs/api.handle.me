// Read-only comparison of the two ways the scanner can see the same blocks: Demeter's block stream against Koios (what the block
// scan reads). It builds the records each would give and compares them. It opens no store and changes nothing.
//
//   NETWORK=MAINNET SCANNER_CHAIN_SOURCE=demeter tsx -r tsconfig-paths/register scripts/compare-scanner-sources.ts
//
// One stream over recent blocks nominates COMPARE_HANDLE_BLOCKS (100) blocks with Handle transactions, and COMPARE_ORDINARY_BLOCKS
// (100) of the others are sampled. Every transaction of each picked block is read from Koios, so a missed or extra one shows.
// One request per COMPARE_INTERVAL_MS (1000), at most COMPARE_MAX_REQUESTS (200). A refusal or stated wait stops it.
import 'dotenv/config';
import { isDeepStrictEqual } from 'node:util';
import { HANDLE_POLICIES, Network, NETWORK } from '@koralabs/kora-labs-common';
import { KoiosTxInfo } from '../interfaces/provider.interface';
import { consumeCompleteDemeterBlocks, DemeterBlock, watchDemeterEvents } from '../services/demeter/utxorpc.service';
import { getDemeterRestConfig } from '../utils/demeterRestConfig';
import { blockfrostApiCall, buildUTxOsFromKoiosTxs, defaultKoiosSettings, fetchKoios } from '../utils/helpers';

const number = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const HANDLE_BLOCKS = number('COMPARE_HANDLE_BLOCKS', 100);
const ORDINARY_BLOCKS = number('COMPARE_ORDINARY_BLOCKS', 100);
const RANGE = number('COMPARE_RANGE_BLOCKS', 2000);
const INTERVAL_MS = number('COMPARE_INTERVAL_MS', 1000);
const MAX_REQUESTS = number('COMPARE_MAX_REQUESTS', 200);
const STREAM_TIMEOUT_MS = 300_000;
const policies = Object.keys(HANDLE_POLICIES[NETWORK.toLowerCase() as Network] ?? {});

const used: Record<string, number> = { demeterRest: 0, demeterStream: 0, koios: 0 };
let lastRequest = 0;
const paced = async <T>(source: keyof typeof used, request: () => Promise<T>): Promise<T> => {
    const total = Object.values(used).reduce((a, b) => a + b, 0);
    if (total >= MAX_REQUESTS) throw new Error(`Request budget of ${MAX_REQUESTS} is used up`);
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, lastRequest + INTERVAL_MS - Date.now())));
    lastRequest = Date.now();
    used[source]++;
    return request();
};

const koios = <T>(path: string, body?: Record<string, unknown>) =>
    paced('koios', () => fetchKoios(path, body ? 'POST' : 'GET', body && JSON.stringify(body)) as Promise<T>);
const rest = <T>(path: string) => paced('demeterRest', async () => {
    const response = await blockfrostApiCall(path);
    if (!response.ok) throw new Error(`Demeter REST ${path}: ${response.status}`);
    return response.json() as Promise<T>;
});
const chunks = <T>(items: T[], size: number) => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

type Point = { slot: number; hash: string; height: number };
const koiosTxs = async (hashes: string[]) => (await chunks(hashes, 35).reduce<Promise<KoiosTxInfo[]>>(async (all, batch) =>
    [...await all, ...await koios<KoiosTxInfo[]>('tx_info', { _tx_hashes: batch, ...defaultKoiosSettings })], Promise.resolve([])));

/** The blocks the stream gives after `from`, until enough of them hold Handle transactions or `lastHeight` is reached. */
const streamBlocks = (from: Point, lastHeight: number) => paced('demeterStream', async () => {
    const blocks: DemeterBlock[] = [];
    const done = new Error('done');
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), STREAM_TIMEOUT_MS);
    let handleBlocks = 0;
    try {
        await consumeCompleteDemeterBlocks(watchDemeterEvents(from, policies, abort.signal), { slot: Number.MAX_SAFE_INTEGER, hash: '' }, async (block) => {
            blocks.push(block);
            if (block.transactions.length) handleBlocks++;
            if (handleBlocks >= HANDLE_BLOCKS || block.ref.height >= lastHeight) throw done;
        }, async (txHash) => (await koiosTxs([txHash]))[0]);
    } catch (error) {
        if (error !== done) throw abort.signal.aborted ? new Error(`The stream did not finish within ${STREAM_TIMEOUT_MS}ms`) : error;
    } finally {
        clearTimeout(timer);
        abort.abort();
    }
    return blocks;
});

const touchesHandles = (tx: KoiosTxInfo) => [...tx.assets_minted ?? [], ...tx.outputs.flatMap((o) => o.asset_list ?? []),
    ...(tx.inputs as { asset_list?: { policy_id: string }[] }[]).flatMap((i) => i.asset_list ?? [])].some((a) => policies.includes(a.policy_id));

/** What the scanner would take from a block's transactions. */
const projection = (txs: KoiosTxInfo[], datums: Map<string, string>) => ({
    transactions: txs.map((t) => t.tx_hash).sort(),
    utxos: buildUTxOsFromKoiosTxs(txs, datums).sort((a, b) => a.id.localeCompare(b.id)),
    spent: txs.flatMap((t) => t.inputs.map((i) => `${i.tx_hash}#${i.tx_index}`)).sort(),
    burned: txs.flatMap((t) => (t.assets_minted ?? []).filter((a) => BigInt(a.quantity) < 0n && policies.includes(a.policy_id)).map((a) => `${a.policy_id}.${a.asset_name}`)).sort()
});

const datumsFor = async (txs: KoiosTxInfo[]) => {
    const hashes = [...new Set(txs.flatMap((t) => t.outputs.filter((o) => !o.inline_datum?.bytes && o.datum_hash).map((o) => o.datum_hash!)))];
    const found = new Map<string, string>();
    for (const batch of chunks(hashes, 40)) {
        for (const row of await koios<{ datum_hash: string; bytes: string }[]>('datum_info', { _datum_hashes: batch })) found.set(row.datum_hash, row.bytes);
    }
    return found;
};

const report = { network: NETWORK, handleBlocks: 0, ordinaryBlocks: 0, transactions: 0, utxos: 0, mismatches: [] as { height: number; fields: string[] }[], stopped: '', requests: used };

const main = async () => {
    // Without the Demeter setting the REST helper would read hosted Blockfrost and prove nothing.
    if (!getDemeterRestConfig()) throw new Error('Set NETWORK=MAINNET and SCANNER_CHAIN_SOURCE=demeter');

    const tip = await rest<Point>('blocks/latest');
    const newest = tip.height - 20;
    const start = await rest<Point>(`blocks/${newest - RANGE}`);
    const streamed = await streamBlocks(start, newest);

    const withHandles = streamed.filter((b) => b.transactions.length);
    const others = streamed.filter((b) => !b.transactions.length);
    const step = Math.max(1, Math.floor(others.length / Math.max(1, ORDINARY_BLOCKS)));
    const ordinary = others.filter((_, i) => i % step === 0).slice(0, ORDINARY_BLOCKS);
    const picked = [...withHandles, ...ordinary].sort((a, b) => a.ref.height - b.ref.height);
    if (!withHandles.length) throw new Error('No block with a Handle transaction in the range, so nothing is proved');

    // Hashes and transaction counts from Demeter REST, the list the catch-up path walks.
    const listed = new Map<number, Point & { tx_count: number }>();
    const last = picked[picked.length - 1].ref.height;
    for (let page = 1; (page - 1) * 100 < last - start.height; page++) {
        for (const block of await rest<(Point & { tx_count: number })[]>(`blocks/${start.hash}/next?order=asc&count=100&page=${page}`)) listed.set(block.height, block);
    }

    const txRows: { block_hash: string; tx_hash: string }[] = [];
    for (const batch of chunks(picked.map((b) => b.ref.hash), 30)) txRows.push(...await koios<typeof txRows>('block_txs', { _block_hashes: batch }));
    const all = await koiosTxs(txRows.map((r) => r.tx_hash));
    const expected = all.filter(touchesHandles);
    const datums = await datumsFor([...picked.flatMap((b) => b.transactions), ...expected]);

    for (const { ref, transactions } of picked) {
        const complete = all.filter((t) => t.block_height === ref.height);
        const [stream, scan] = [projection(transactions, datums), projection(expected.filter((t) => t.block_height === ref.height), datums)];
        const fields = (Object.keys(stream) as (keyof typeof stream)[]).filter((key) => !isDeepStrictEqual(stream[key], scan[key])) as string[];
        if (listed.get(ref.height)?.hash !== ref.hash) fields.push('block hash');
        if (complete.length !== listed.get(ref.height)?.tx_count) fields.push('Koios transaction count');
        if (fields.length) report.mismatches.push({ height: ref.height, fields });
        report.transactions += scan.transactions.length;
        report.utxos += scan.utxos.length;
    }
    report.handleBlocks = withHandles.length;
    report.ordinaryBlocks = ordinary.length;
};

main()
    .catch((error) => { report.stopped = (error as Error).message; process.exitCode = 1; })
    .finally(() => {
        console.log(JSON.stringify(report, null, 2));
        if (report.mismatches.length && !process.exitCode) process.exitCode = 2;
    });
