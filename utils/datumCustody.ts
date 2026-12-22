import { AssetNameLabel, decodeAddress, NETWORK, UTxOWithTxInfo } from '@koralabs/kora-labs-common';

// Script hashes whose outputs may set a Handle's reference (LBL_100) or virtual (LBL_000) datum.
// Whoever holds such a token can attach any datum to it. A network without a list is not restricted.
// Test networks: the scripts in their personalization settings and every script holding such a token. Add a new one here before using it.
const DATUM_SCRIPTS: Partial<Record<string, string[]>> = {
    preview: [
        '8585b4892cec81880ed30d7e80fb0ffbe15c5224b76d2cc4e3dd040d',
        '7cf105586f77934a524c9e78f8879a33460104f9578e9ac927f577e3',
        '7a04600f22a7101eaad5fdb86d0a91c78bf5c8eb29e86799bda830ed',
        '7ee22d7c8a51827a13b66a42ac6a21960f2980d5aaec1c1e4d6ba0ec',
        '3ac54dace81eb69b2c974a1db2b89f2529fbf4da97c482decb32b6a5',
        '503d94a31d3e6c3592323962a263273e2557c749f35e36e5a2d69011',
        'ec32923da9bb4c103201d318c1e36516a550fbd93757b45454727480',
        '5807ab5e9de854bbbb301b42e29057604fdb3c7cf567d3c6177c6ece',
        '335f00b0b8ec567cc8eb0ff19ce0f390e426ef9c773bdb2392c28d26',
        'fd517730c0d5b52dc5e0bf5f05c40545cc4a7a052f0513f7cf89befb',
        'f59809996302802e4c8ff5f487cdeb912a63f478762328bd70b83d88',
        'fea80d3ce9b568cec4e4488c6951d26a1a7631bd674a0918b568fd39',
        '43051b091516485d6c824f949a250645c18c81ba7a03f2f68c8351e1',
        '70e69394ee67cafa30c1ebd94dcce6e372551a71be86cb22e34e6860',
        '7a3b967735e4365e9cfe4e1f7333ff80f774c5432bab94c29c96a7eb',
        '6b9e2eeb695348a3515eec0d5337de0637b369755c589bf776f34b1d',
        'f74fd988102ef091d7e2c1013bfecdcc348dec1b65140ca5a5774c3f',
        '8e3039633a3d26d65897557ece137a4b2fdca933ddf12ccc817985a3',
        'bbbcbb120547a0393893bb531d754fa0317f51d1510b317f0489df1d',
        '688edc94904c5286ac5cc0ada61b9c847a8d23018829832e0e95b111',
        'd8aa5d9bbfca68b0b6f275a2589d621b9559dc0f4c03acca31de5c83',
        '9b28e2330e69119a93fd502d35f907bd81b29f1c0a8f59fc33bd1945',
        '4fa022f3d197e8d49758744f44f216675b38d9e5ad798256f486cfb9',
        '6a49f636f9818816184e72c64e2b226af403f26beb4db513ea1201c5',
        'f0616502edc86dd72dbedf79ca8e91984c60c995ad2e7431f9c1ac2f',
        '8efe2e73a627ff5f28c9719fdfffda16c56d1ee13ea35e166c8b36b6',
        'a7a68632a80ea10ea9894b1d56a3bc12675efc2406a5db1d32e1fd0a',
        '8fbd11ababc49d7f84e39ed9dac004c089c562b3502748042b35c25e',
        '5298e0e10ca0d3b90be2a8022f60954dfb7c48856f4f5c01f6dad0a6',
        '51530e22383d924a8e6955d3c63f5622d079eb7cbd6794242c457230',
        '1fcfe6fd763e2f268625a8b70841a319df08a140adb09602f1e6dcae'
    ],
    preprod: [
        '8585b4892cec81880ed30d7e80fb0ffbe15c5224b76d2cc4e3dd040d',
        'fea80d3ce9b568cec4e4488c6951d26a1a7631bd674a0918b568fd39',
        '5807ab5e9de854bbbb301b42e29057604fdb3c7cf567d3c6177c6ece',
        '7cf105586f77934a524c9e78f8879a33460104f9578e9ac927f577e3',
        'ef4ff4e4b57985d36d168dbe99590d7a46bda9361f45baa60db076ed',
        '3ac54dace81eb69b2c974a1db2b89f2529fbf4da97c482decb32b6a5',
        'd84e5bd5394b96cb61104439732fdf31fe272275f4a3235c105bc332',
        '06da5470c0b041bbe343dd9de33124d12ca6033dadd64a503f4ccfcb',
        '335f00b0b8ec567cc8eb0ff19ce0f390e426ef9c773bdb2392c28d26',
        '5c1553ba76961696e608c8a34a16f2226d48e5537970ec4cfbb5a56b',
        'fe44b5fde6d1a406985bdfb85b769e9093eb8136dd7acade9de5a946',
        '1f6f44eb9f2a6a2d880f54b630f226c24b45f4bfde2edb26773ffd0a',
        '7ee22d7c8a51827a13b66a42ac6a21960f2980d5aaec1c1e4d6ba0ec',
        '935d0d463c7f6050e89275e92700e423bda20d9499c4318765bd9aa8',
        '7a04600f22a7101eaad5fdb86d0a91c78bf5c8eb29e86799bda830ed',
        'afd0390e8d5665b52ad3fedafe75c561d38b755f8183508d9b5cd260',
        'fd517730c0d5b52dc5e0bf5f05c40545cc4a7a052f0513f7cf89befb',
        '503d94a31d3e6c3592323962a263273e2557c749f35e36e5a2d69011',
        '29e2ad20b4ea5629a26cd36c0499568d27daf768673223ffb35d84ff',
        '51438a5c53b439c5484184421306a9a122669b64d9848e5156a45bb6',
        '25908f49399026744e084cfd3e8945326cb393c160214e210200058e',
        '339e67fa06eb0f125849ef54657710d6c5003ea94abc7bfc2c236947',
        '9b85d225e2b8e71f123eecb10fae74a047021980768244202e2eecde',
        '5298e0e10ca0d3b90be2a8022f60954dfb7c48856f4f5c01f6dad0a6',
        '51530e22383d924a8e6955d3c63f5622d079eb7cbd6794242c457230',
        '1fcfe6fd763e2f268625a8b70841a319df08a140adb09602f1e6dcae'
    ],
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

export type CustodyUTxO = UTxOWithTxInfo & { unverified_datum?: boolean };

export const isDatumToken = (assetName: string) => assetName.startsWith(AssetNameLabel.LBL_000) || assetName.startsWith(AssetNameLabel.LBL_100);

export const datumAssets = (utxo: CustodyUTxO) => (utxo.handles ?? []).flatMap(([policy, names]) => names.filter(isDatumToken).map((name) => ({ policy, name, asset: `${policy}.${name}` })));

const atApprovedScript = (address: string) => {
    const scripts = DATUM_SCRIPTS[NETWORK.toLowerCase()];
    if (!scripts) return true;
    const hex = decodeAddress(address);
    // Address header types 1, 3, 5 and 7 pay to a script.
    return !!hex && '1357'.includes(hex[0]) && scripts.includes(hex.slice(2, 58));
};

export const isDatumSource = (utxo: CustodyUTxO) => !utxo.unverified_datum && atApprovedScript(utxo.address);

// A token arriving from an unverified holding stays unverified, even at an approved script: anyone can send to a script.
export const markUnverifiedDatums = (outputs: CustodyUTxO[], holdings: CustodyUTxO[]) => {
    const unverified = new Set(holdings.filter((holding) => !isDatumSource(holding)).flatMap((holding) => datumAssets(holding).map(({ asset }) => asset)));
    for (const output of outputs) {
        if (datumAssets(output).some(({ asset }) => unverified.has(asset))) output.unverified_datum = true;
    }
};
