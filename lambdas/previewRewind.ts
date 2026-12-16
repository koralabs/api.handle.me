import { AssetNameLabel, HANDLE_POLICIES, StoredHandle, UTxOWithTxInfo } from '@koralabs/kora-labs-common';
import { BlockfrostBlock, KoiosTxInfo } from '../interfaces/provider.interface';
import { fetchKoios } from '../utils/helpers';
import { KoiosAdmission } from '../utils/koiosRateLimit';
import { getHandleNameFromAssetName } from '../services/ogmios/utils';

const OWNER = [AssetNameLabel.LBL_222, AssetNameLabel.LBL_000, ''];
const AUXILIARY = [AssetNameLabel.LBL_100, AssetNameLabel.LBL_001, AssetNameLabel.LBL_002, AssetNameLabel.LBL_003, AssetNameLabel.LBL_004];
const hash = (x: unknown): x is string => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const unknown = (detail: string) => new Error(`Unproved Preview rewind: ${detail}`);

interface AssetOutref {
    tx_hash: string;
    tx_index: number;
    block_height: number;
    address: string;
    value: string;
    is_spent: boolean;
    asset_list: { policy_id: string; asset_name: string; quantity: string }[];
}

export function assertPreviewCanonicalWindow(blocks: BlockfrostBlock[], tip: { hash: string; slot: number; height: number }): void {
    if (!hash(tip.hash) || !Number.isSafeInteger(tip.slot) || tip.slot <= 0 || !Number.isSafeInteger(tip.height) || tip.height <= 0 ||
        blocks.at(-1)?.hash !== tip.hash || blocks.at(-1)?.slot !== tip.slot || blocks.at(-1)?.height !== tip.height ||
        blocks.some((block, i) => !hash(block.hash) || !Number.isSafeInteger(block.slot) || block.slot <= 0 ||
            !Number.isSafeInteger(block.height) || block.height <= 0 ||
            (i > 0 && (block.previous_block !== blocks[i - 1].hash || block.height !== blocks[i - 1].height + 1 || block.slot <= blocks[i - 1].slot)))) {
        throw unknown('incomplete canonical block window');
    }
}

// Count absence across owner-token forms and supported policies, not just an auxiliary
// label or the orphan's exact unit. An alternative or duplicate owner must not be erased.
export async function readPreviewRewind(handles: StoredHandle[], head: BlockfrostBlock, tip: { hash: string; slot: number; height: number }, blocks: BlockfrostBlock[], admission: KoiosAdmission,
    readTxs: (ids: string[]) => Promise<KoiosTxInfo[]>, convert: (txs: KoiosTxInfo[]) => Promise<UTxOWithTxInfo[]>) {
    assertPreviewCanonicalWindow(blocks, tip);
    if (!blocks.some(block => block.hash === head.hash && block.slot === head.slot && block.height === head.height)) {
        throw unknown('rewind predecessor is outside the canonical block window');
    }
    const verifyTip = async () => {
        const result = await fetchKoios('tip', 'GET', undefined, admission, { exactRows: true });
        const row = result[0];
        if (result.length !== 1 || !row || !hash(tip.hash) || row.hash !== tip.hash || row.abs_slot !== tip.slot || row.block_no !== tip.height) throw unknown('Koios and canonical tip differ');
    };
    await verifyTip();
    const outputs = new Map<string, { row: AssetOutref; units: Map<string, Set<string>> }>();
    const hasOwner = new Map<string, string>();
    const unitsByName = new Map<string, { owner: boolean; name: string; policy: string }>();
    const units: [string, string][] = [];
    for (const { name } of handles) {
        const suffix = Buffer.from(name, 'utf8').toString('hex');
        for (const policy of Object.keys(HANDLE_POLICIES.preview)) for (const label of [...OWNER, ...AUXILIARY]) {
            const asset = label + suffix;
            if (asset.length > 64) continue;
            units.push([policy, asset]);
            unitsByName.set(policy + asset, { owner: OWNER.some(l => l === label), name, policy });
        }
    }
    const seen = new Set<string>();
    // The number of bytes in a Koios request matters. At most 35 policy/asset pairs fit below 4.7KB.
    for (let offset = 0; offset < units.length; offset += 35) {
        const batch = units.slice(offset, offset + 35);
        const requested = new Set(batch.map(([p, a]) => p + a));
        const rows: AssetOutref[] = await fetchKoios('asset_utxos', 'POST', JSON.stringify({ _asset_list: batch, _extended: true }), admission, { exactRows: true });
        const pageRefs = new Set<string>();
        for (const row of rows) {
            if (!row || row.is_spent !== false || !hash(row.tx_hash) || !Number.isSafeInteger(row.tx_index) || row.tx_index < 0 ||
                !Number.isSafeInteger(row.block_height) || row.block_height <= 0 || row.block_height > tip.height ||
                typeof row.address !== 'string' || !row.address.startsWith('addr_test1') || !/^[1-9]\d*$/.test(row.value) || !Array.isArray(row.asset_list)) throw unknown('invalid asset output');
            const ref = `${row.tx_hash}#${row.tx_index}`;
            if (pageRefs.has(ref)) throw unknown('duplicate asset output');
            pageRefs.add(ref);
            const matches = row.asset_list.filter(a => a && requested.has(a.policy_id + a.asset_name));
            if (!matches.length) throw unknown('foreign asset output');
            const prior = outputs.get(ref);
            if (prior && (row.address !== prior.row.address || row.value !== prior.row.value || row.block_height !== prior.row.block_height)) throw unknown('inconsistent output across batches');
            const output = prior ?? { row, units: new Map<string, Set<string>>() };
            outputs.set(ref, output);
            for (const asset of matches) {
                const unit = asset.policy_id + asset.asset_name;
                const got = unitsByName.get(unit)!;
                if (!/^[1-9]\d*$/.test(asset.quantity) || seen.has(`${ref}:${unit}`)) throw unknown('invalid asset quantity or duplicate unit');
                seen.add(`${ref}:${unit}`);
                if (got.owner) {
                    if (asset.quantity !== '1' || hasOwner.has(got.name)) throw unknown(`ambiguous ownership for ${got.name}`);
                    hasOwner.set(got.name, got.policy);
                }
                const names = output.units.get(got.policy) ?? new Set<string>();
                names.add(asset.asset_name);
                output.units.set(got.policy, names);
            }
        }
    }
    // Current UTxOs cannot prove an owner was absent at the predecessor: it may have
    // existed there and been burned later. Refuse until historical state is provable.
    if (handles.some(({ name }) => !hasOwner.has(name))) throw unknown('current absence does not prove predecessor absence');
    const ids = [...new Set([...outputs.values()].map(({ row }) => row.tx_hash))];
    const txs = ids.length ? await readTxs(ids) : [];
    const byId = new Map(txs.map(tx => [tx.tx_hash, tx]));
    const canonical = new Map(blocks.map(block => [block.height, block]));
    const firstHeight = Math.min(...blocks.map(block => block.height));
    if (txs.length !== ids.length || byId.size !== ids.length) throw unknown('incomplete output parents');
    for (const { row, units } of outputs.values()) {
        const tx = byId.get(row.tx_hash);
        const block = canonical.get(row.block_height);
        // A current unspent output beyond the ancestor cannot be restored at the ancestor.
        // In particular, pre-applying it here would let forward replay count its mint twice.
        if (row.block_height > head.height) throw unknown('live output is beyond the rewind predecessor');
        const found = tx?.outputs?.filter(o => o.tx_index === row.tx_index);
        if (!tx || (tx as KoiosTxInfo & { valid_contract?: boolean }).valid_contract !== true || !hash(tx.block_hash) ||
            tx.block_height !== row.block_height || !Number.isSafeInteger(tx.absolute_slot) || tx.absolute_slot <= 0 || tx.absolute_slot > tip.slot ||
            (row.block_height >= firstHeight && (!block || tx.block_hash !== block.hash || tx.absolute_slot !== block.slot)) ||
            found?.length !== 1 || found[0].tx_hash !== row.tx_hash || found[0].payment_addr?.bech32 !== row.address || found[0].value !== row.value ||
            [...units].some(([policy, names]) => [...names].some(asset => !found[0].asset_list?.some(a => a.policy_id === policy && a.asset_name === asset && a.quantity === row.asset_list.find(r => r.policy_id === policy && r.asset_name === asset)?.quantity)))) {
            throw unknown('output did not match an applied canonical parent');
        }
    }
    const result: { full: UTxOWithTxInfo; affected: UTxOWithTxInfo }[] = [];
    const converted = txs.length ? await convert(txs) : [];
    const byRef = new Map(converted.map(utxo => [utxo.id, utxo]));
    for (const [ref, { units }] of outputs) {
        const full = byRef.get(ref);
        if (!full || full.slot > head.slot || [...units].some(([p, assets]) => [...assets].some(a => !full.handles.some(([policy, names]) => policy === p && names.includes(a))))) {
            throw unknown('canonical output was not decoded at the predecessor');
        }
        const handles = full.handles.map(([p, names]) => [p, names.filter(n => units.get(p)?.has(n) && hasOwner.get(getHandleNameFromAssetName(n).name) === p)] as [string, string[]]).filter(([, names]) => names.length);
        if (!handles.length) continue;
        const mint = full.mint.map(([p, assets]) => [p, assets.filter(n => units.get(p)?.has(n) && hasOwner.get(getHandleNameFromAssetName(n).name) === p)] as [string, string[]]).filter(([, assets]) => assets.length);
        result.push({ full, affected: { ...full, handles, mint } });
    }
    await verifyTip();
    return { outputs: result.sort((a, b) => a.full.slot - b.full.slot || a.full.index - b.full.index), hasOwner };
}
