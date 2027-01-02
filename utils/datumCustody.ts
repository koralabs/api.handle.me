import { AssetNameLabel, decodeAddress, NETWORK, UTxOWithTxInfo } from '@koralabs/kora-labs-common';

// Script hashes whose outputs may set a Handle's reference (LBL_100) or virtual (LBL_000) datum.
// Whoever holds such a token can attach any datum to it. A network without a list is not restricted.
const DATUM_SCRIPTS: Partial<Record<string, string[]>> = {
    mainnet: [
        'd84e5bd5394b96cb61104439732fdf31fe272275f4a3235c105bc332',
        '5cd18d995b79d3dab1d5190f84d73f3966610420254ac0379bbbfe1a',
        '503d94a31d3e6c3592323962a263273e2557c749f35e36e5a2d69011',
        '4cd9e0bd6c1639f6c61d46288bc2094112cefa216ff501d75ccdea41',
        'acbb75f1996b1f50a4a8719307695b6e280c6c3db0d50207c390b6dd',
        '7cf105586f77934a524c9e78f8879a33460104f9578e9ac927f577e3',
        '7a04600f22a7101eaad5fdb86d0a91c78bf5c8eb29e86799bda830ed'
    ]
};

// The SubHandle settings scripts, for a root's (LBL_001) settings datum.
const SETTINGS_SCRIPTS: typeof DATUM_SCRIPTS = {
    mainnet: ['8783d8f1f436f97da2a229b4f9cf01163802ed88d8855ef978d2ad55', '020c5d23c38087ae006e01926cba57ff0022287f9e6fafeb891b77a0', '52c6af0c9b744b4eecce838538a52ceb155038b3de68e2bb2fa8fc37']
};

/** `left_custody`: this output took a datum token from an approved holding to an unapproved one. */
export type CustodyUTxO = UTxOWithTxInfo & { unverified_datum?: boolean; left_custody?: boolean };

export const isDatumToken = (assetName: string) => assetName.startsWith(AssetNameLabel.LBL_000) || assetName.startsWith(AssetNameLabel.LBL_100) || assetName.startsWith(AssetNameLabel.LBL_001);

export const datumAssets = (utxo: CustodyUTxO) => (utxo.handles ?? []).flatMap(([policy, names]) => names.filter(isDatumToken).map((name) => ({ policy, name, asset: `${policy}.${name}` })));

const atApprovedScript = (address: string, assetName: string) => {
    const lists = assetName.startsWith(AssetNameLabel.LBL_001) ? SETTINGS_SCRIPTS : DATUM_SCRIPTS;
    const scripts = lists[NETWORK.toLowerCase()];
    if (!scripts) return true;
    const hex = decodeAddress(address);
    // Address header types 1, 3, 5 and 7 pay to a script.
    return !!hex && '1357'.includes(hex[0]) && scripts.includes(hex.slice(2, 58));
};

export const isDatumSource = (utxo: CustodyUTxO) => !utxo.unverified_datum && datumAssets(utxo).every(({ name }) => atApprovedScript(utxo.address, name));

// A token arriving from an unverified holding stays unverified, even at an approved script: anyone can send to a script.
export const markUnverifiedDatums = (outputs: CustodyUTxO[], holdings: CustodyUTxO[]) => {
    const unverified = new Set(holdings.filter((holding) => !isDatumSource(holding)).flatMap((holding) => datumAssets(holding).map(({ asset }) => asset)));
    const verified = new Set(holdings.filter(isDatumSource).flatMap((holding) => datumAssets(holding).map(({ asset }) => asset)));
    for (const output of outputs) {
        if (datumAssets(output).some(({ name, asset }) => verified.has(asset) && !atApprovedScript(output.address, name))) output.left_custody = true;
        if (datumAssets(output).some(({ asset }) => unverified.has(asset))) output.unverified_datum = true;
    }
};
