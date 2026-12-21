export const getPreviewDemeterRestConfig = () => {
    const apiKey = process.env.DEMETER_BLOCKFROST_API_KEY?.trim();
    if (!apiKey) throw new Error('DEMETER_BLOCKFROST_API_KEY is required for Preview');
    return { baseUrl: 'https://cardano-preview.blockfrost-m1.dmtr.host', apiKey };
};
