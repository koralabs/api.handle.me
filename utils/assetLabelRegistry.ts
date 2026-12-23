// WS1 — asset-label registry encoding (api side).
//
// The MPT (Merkle-Patricia-Forestry) value at each handle key is the handle's canonical
// asset-label registry: the sorted set of the CIP-67 label prefixes it currently holds, out of
// the *tracked* labels {001, 002, 003, 004}. The api is the off-chain source of truth for this
// root; the on-chain `demimntmpt` minting-data validator maintains the byte-identical value via
// its `MintLabelAssets` redeemer. If these two encodings ever diverge, the api root stops
// matching the chain and the minting engine deadlocks — so this MUST stay byte-for-byte identical
// to:
//   - decentralized-minting/src/store/labelSet.ts        (the sorted 4-byte-prefix set)
//   - decentralized-minting/smart-contract/lib/decentralized_minting/{label_set,registry_value}.ak
// Any change to the encoding here must be mirrored there (and vice-versa). `assetLabelRegistry.test.ts`
// pins shared vectors so drift fails CI rather than corrupting the root silently.
//
// Trie note: the JS MPF treats string values as UTF-8, so the value bytes must be inserted via
// `valueBuffer(hex)` (Buffer.from(hex,'hex')), never the hex string itself.

// ───────────────────────── tracked labels ─────────────────────────
//
// The four per-handle assets that belong in the registry (CIP-67 4-byte prefixes). 001 = sub-handle
// settings; 002/003/004 are reserved (not yet minted) but the api tracks them so they register the
// moment they appear. NOT in the set: 100 (reference), 222 (owner NFT), 000 (virtual sub) — those
// govern the handle's *key* presence, not its registry value. The handle's key stays in the MPT
// until its 222 or 000 is burnt; these labels only add/remove from the value.

export const LBL_001 = '00001070';
export const LBL_002 = '000020e0';
export const LBL_003 = '00003090';
export const LBL_004 = '000041c0';

/** The CIP-67 prefixes whose mint/burn mutate a handle's registry value. */
export const REGISTRY_LABEL_PREFIXES: ReadonlySet<string> = new Set([LBL_001, LBL_002, LBL_003, LBL_004]);

/** Is this 4-byte CIP-67 prefix one the registry tracks? (`getHandleNameFromAssetName().assetLabel`) */
export const isRegistryLabel = (assetLabel: string | null | undefined): boolean =>
    !!assetLabel && REGISTRY_LABEL_PREFIXES.has(assetLabel.toLowerCase());

/**
 * MITIGATION, not a root-cause fix. These tokens exist on chain but were minted OUTSIDE the
 * `demimntmpt` MintLabelAssets fold (by validator ba5cb74f…, not the current DeMi script), so the
 * on-chain registry value never included them. The chain root is the authority; counting them makes
 * the api root diverge and deadlocks minting on that network (preview, 2026-12-02: first correct
 * recognition of 003 added two such labels and the root stopped matching).
 * Excluding exactly these (handle, label) pairs reproduces the chain root byte for byte (verified
 * offline against the post-004 chain root f0043423…). The root-cause alternative is an operator
 * on-chain registry sync; remove an entry when the chain value includes its label. Mainnet: none.
 *
 * Preprod (2026-12-12 00:36 UTC): a 001 for e2e7ybbuaq0um4u (an e2e handle) was indexed with no minting-data spend, so
 * the chain registry holds only its 004. Excluding that pair reproduces the chain root ca117e59... from the whole set.
 * Remove it once the chain value includes 00001070, or once that 001 is burnt (it then has nothing to exclude).
 */
export const UNFOLDED_REGISTRY_LABELS: Record<string, Record<string, readonly string[]>> = {
    mainnet: {},
    preview: { e2eg5cwy603gxhb: [LBL_003], e2ersofzduj7n1o: [LBL_003] },
    preprod: { e2e7ybbuaq0um4u: [LBL_001] }
};

/** Does the on-chain registry value for this handle include `label`? False only for the table above. */
export const isFoldedRegistryLabel = (network: string, handleName: string, label: string): boolean =>
    !UNFOLDED_REGISTRY_LABELS[network.toLowerCase()]?.[handleName]?.includes(label.toLowerCase());

/**
 * A stored label set as the chain holds it. Applied where the set is read, too: a set indexed before its entry above was
 * added keeps the label until the token next moves.
 */
export const foldedRegistryLabels = (network: string, handleName: string, set: string): string =>
    (set.match(/.{8}/g) ?? []).filter((label) => isFoldedRegistryLabel(network, handleName, label)).join('');

// ───────────────────────── label set (port of labelSet.ts) ─────────────────────────

const LABEL_WIDTH_HEX = 8; // 4 bytes

const chunks = (set: string): string[] => {
    const out: string[] = [];
    for (let i = 0; i < set.length; i += LABEL_WIDTH_HEX) {
        out.push(set.slice(i, i + LABEL_WIDTH_HEX));
    }
    return out;
};

const normalizeLabel = (label: string): string => {
    const l = label.toLowerCase();
    if (l.length !== LABEL_WIDTH_HEX) {
        throw new Error(`label must be ${LABEL_WIDTH_HEX} hex chars (4 bytes): ${label}`);
    }
    return l;
};

/** Does the canonical label set contain `label`? */
export const containsLabel = (set: string, label: string): boolean =>
    chunks(set.toLowerCase()).includes(normalizeLabel(label));

/** Insert `label`, keeping the set sorted ascending. Throws if already present. */
export const insertLabel = (set: string, label: string): string => {
    const l = normalizeLabel(label);
    const cs = chunks(set.toLowerCase());
    if (cs.includes(l)) throw new Error('LABEL_ALREADY_PRESENT');
    cs.push(l);
    // fixed-width hex sorts lexicographically == on-chain byte order
    cs.sort();
    return cs.join('');
};

/** Remove `label`. Throws if absent. */
export const removeLabel = (set: string, label: string): string => {
    const l = normalizeLabel(label);
    const cs = chunks(set.toLowerCase());
    const idx = cs.indexOf(l);
    if (idx < 0) throw new Error('LABEL_ABSENT');
    cs.splice(idx, 1);
    return cs.join('');
};

/**
 * Idempotent presence-set mutators for the indexer. The chain enforces "minted exactly once"
 * (`insertLabel`/`removeLabel` throw on duplicate/absent); the api scan, by contrast, can re-process
 * the same UTxO (re-scan, rollback-replay) and the user can mint the 001 more than once (the spec:
 * "ignore anything more than one"). So the indexer uses these no-throw variants: ensure-present and
 * ensure-absent collapse multiplicity to a boolean, matching the on-chain set either way.
 */
export const ensureLabel = (set: string, label: string): string =>
    containsLabel(set, label) ? set.toLowerCase() : insertLabel(set, label);

export const ensureNoLabel = (set: string, label: string): string =>
    containsLabel(set, label) ? removeLabel(set, label) : set.toLowerCase();

/**
 * Strict +1 (add) / -1 (remove) delta — mirrors the on-chain `label_set.apply` (throws on a
 * duplicate add or an absent remove). Used to build the proof's new value: it must reproduce
 * exactly what the validator computes, so it is strict, not the idempotent ensure* variants.
 */
export const applyLabel = (set: string, label: string, amount: bigint): string => {
    if (amount === 1n) return insertLabel(set, label);
    if (amount === -1n) return removeLabel(set, label);
    throw new Error('INVALID_AMOUNT');
};

/** The raw value bytes to store in the Trie (UTF-8-safe). */
export const valueBuffer = (set: string): Buffer => Buffer.from(set, 'hex');

// ───────────────────────── registry value (port of registryValue.ts) ─────────────────────────
//
// The registry value is the bare label set: an empty handle stays "", any pure-label handle holds
// its sorted CIP-67 prefix set. Byte-identical to the on-chain `demimntmpt` MintLabelAssets value.

/** The registry value encoding for a handle holding `labels` (lowercased; '' for the empty set). */
export const encodeRegistryValue = (labels: string): string => labels.toLowerCase() || '';

/** The Trie value bytes for a handle holding `labels`. */
export const registryValueBuffer = (labels: string): Buffer => valueBuffer(encodeRegistryValue(labels));
