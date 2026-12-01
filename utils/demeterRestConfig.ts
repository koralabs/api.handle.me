import { Network } from '@koralabs/kora-labs-common';

const hosts: Record<Network, string> = {
    mainnet: 'https://cardano-mainnet.blockfrost-m1.dmtr.host',
    preprod: 'https://cardano-preprod.blockfrost-m1.dmtr.host',
    preview: 'https://cardano-preview.blockfrost-m1.dmtr.host'
};

export const getDemeterRestConfig = () => {
    const network = (process.env.NETWORK ?? 'preview').toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(hosts, network)) throw new Error(`Unsupported Demeter REST network: ${network}`);
    const apiKey = process.env.DEMETER_BLOCKFROST_API_KEY?.trim();
    if (!apiKey) throw new Error('DEMETER_BLOCKFROST_API_KEY is required');
    return { network: network as Network, baseUrl: hosts[network as Network], apiKey };
};
