import { NETWORK } from '@koralabs/kora-labs-common';

// Mainnet reads chain REST from Demeter's Blockfrost-compatible port while SCANNER_CHAIN_SOURCE=demeter, so a deploy alone changes
// nothing and removing the setting goes back. A missing key throws before a request is built: nothing falls back to hosted.
export const getDemeterRestConfig = () => {
    if (NETWORK.toLowerCase() !== 'mainnet' || process.env.SCANNER_CHAIN_SOURCE?.trim().toLowerCase() !== 'demeter') return undefined;
    const apiKey = process.env.DEMETER_BLOCKFROST_API_KEY?.trim();
    if (!apiKey) throw new Error('DEMETER_BLOCKFROST_API_KEY is required for Mainnet');
    return { baseUrl: 'https://cardano-mainnet.blockfrost-m1.dmtr.host', apiKey };
};
