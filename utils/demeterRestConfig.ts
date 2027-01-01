import { NETWORK } from '@koralabs/kora-labs-common';

// Operator scripts select their own network explicitly and never fall back to hosted Blockfrost.
export const requireDemeterRestConfig = (network: string) => {
    const normalized = network.toLowerCase();
    if (normalized !== 'preview' && normalized !== 'preprod' && normalized !== 'mainnet') {
        throw new Error(`Unsupported Demeter REST network: ${network}`);
    }
    const apiKey = process.env.DEMETER_BLOCKFROST_API_KEY?.trim();
    const label = { preview: 'Preview', preprod: 'Preprod', mainnet: 'Mainnet' }[normalized];
    if (!apiKey) throw new Error(`DEMETER_BLOCKFROST_API_KEY is required for ${label}`);
    return { baseUrl: `https://cardano-${normalized}.blockfrost-m1.dmtr.host`, apiKey };
};

// Mainnet runtime selection is unchanged: only the existing Demeter scanner setting selects this REST port.
export const getDemeterRestConfig = () => {
    if (NETWORK.toLowerCase() !== 'mainnet' || process.env.SCANNER_CHAIN_SOURCE?.trim().toLowerCase() !== 'demeter') return undefined;
    return requireDemeterRestConfig('mainnet');
};
