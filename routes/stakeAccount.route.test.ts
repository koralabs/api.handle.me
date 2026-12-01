import { NETWORK } from '@koralabs/kora-labs-common';
import { bech32 } from 'bech32';
import express from 'express';
import request from 'supertest';
import errorMiddleware from '../middlewares/error.middleware';
import StakeAccountRoute from './stakeAccount.route';

const network = NETWORK.toLowerCase();
const address = bech32.encode(network === 'mainnet' ? 'stake' : 'stake_test', bech32.toWords([network === 'mainnet' ? 0xe1 : 0xe0, ...Array(28).fill(34)]), 100);
const url = `/stake-accounts/${network}/${address}`;
const app = express();
app.use(new StakeAccountRoute().router);
app.use(errorMiddleware);

describe('public stake account lookup', () => {
    const originalFetch = global.fetch;
    afterEach(() => { global.fetch = originalFetch; });

    // Public response contains only the requested account's staking state; returning provider balances leaks extra data.
    it('queries only account_info and returns the scoped response', async () => {
        const fetch = jest.fn().mockResolvedValue(new Response(JSON.stringify([{ stake_address: address, status: 'registered', delegated_pool: 'pool1example', total_balance: '123' }]), { status: 200 }));
        global.fetch = fetch;
        const response = await request(app).get(url);
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ stake_address: address, status: 'registered', delegated_pool: 'pool1example' });
        expect(fetch.mock.calls[0][0]).toBe(`https://${network === 'mainnet' ? 'api' : network}.koios.rest/api/v1/account_info`);
        expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ _stake_addresses: [address] });
        expect(fetch.mock.calls[0][1].method).toBe('POST');
    });

    // Unknown accounts remain distinct from errors; mapping malformed or failed provider responses to 404 breaks these assertions.
    it('distinguishes missing accounts and provider errors', async () => {
        const fetch = jest.fn().mockResolvedValueOnce(new Response('[]', { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify([{ stake_address: address, status: 'registered' }]), { status: 200 }))
            .mockResolvedValueOnce(new Response('{}', { status: 500 }));
        global.fetch = fetch;
        expect((await request(app).get(url)).body.code).toBe('stake_account_not_found');
        expect((await request(app).get(url)).status).toBe(502);
        expect((await request(app).get(url)).status).toBe(502);
    });

    // A Koios 429 blocks subsequent callers rather than consuming more quota; dropping the shared hold causes a second fetch.
    it('preserves the shared provider rate-limit hold', async () => {
        const fetch = jest.fn().mockResolvedValue(new Response('{}', { status: 429, headers: { 'Retry-After': '65' } }));
        global.fetch = fetch;
        expect((await request(app).get(url)).status).toBe(503);
        expect((await request(app).get(url)).status).toBe(503);
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    // Invalid address/network input never reaches Koios; removing validation sends the request and fails the assertion.
    it('rejects invalid addresses, network mismatches and query overrides', async () => {
        const fetch = jest.fn(); global.fetch = fetch;
        expect((await request(app).get(`/stake-accounts/${network}/stake1invalid`)).status).toBe(400);
        expect((await request(app).get(`/stake-accounts/${network === 'preview' ? 'preprod' : 'preview'}/${address}`)).status).toBe(400);
        expect((await request(app).get(`${url}?url=https://example.com`)).status).toBe(400);
        expect(fetch).not.toHaveBeenCalled();
    });
});
