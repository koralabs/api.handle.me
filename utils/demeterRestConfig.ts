import { NETWORK } from '@koralabs/kora-labs-common';

// Preprod reads the Blockfrost-compatible REST API from Demeter; hosted Blockfrost Preprod ends 2026-12-30.
// A missing key throws before a request is built, so nothing can fall back to the hosted API.
export const getDemeterRestConfig = () => {
    if (NETWORK.toLowerCase() !== 'preprod') return undefined;
    const apiKey = process.env.DEMETER_BLOCKFROST_API_KEY?.trim();
    if (!apiKey) throw new Error('DEMETER_BLOCKFROST_API_KEY is required for Preprod');
    return { baseUrl: 'https://cardano-preprod.blockfrost-m1.dmtr.host', apiKey };
};
