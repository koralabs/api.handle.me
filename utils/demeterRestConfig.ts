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

// REST reads on Mainnet require Demeter, independent of the scanner's stream selection.
export const getDemeterRestConfig = () => NETWORK.toLowerCase() === 'mainnet' ? requireDemeterRestConfig('mainnet') : undefined;
