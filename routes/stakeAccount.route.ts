import { NETWORK } from '@koralabs/kora-labs-common';
import { bech32 } from 'bech32';
import { NextFunction, Request, Response, Router } from 'express';
import { ApiError } from '../utils/apiError';
import { fetchKoios } from '../utils/helpers';
import { observeKoiosHeaders } from '../utils/koiosRateLimit';
import { allowQueryParams } from '../utils/queryParamGuard';
import BaseRoute from './base';

class StakeAccountRoute extends BaseRoute {
    public path = '/stake-accounts';
    public router = Router();

    constructor() {
        super();
        this.router.get(`${this.path}/:network/:address`, allowQueryParams(), this.index);
    }

    private async index(req: Request, res: Response, next: NextFunction): Promise<void> {
        const { network, address } = req.params;
        try {
            if (!['mainnet', 'preview', 'preprod'].includes(network) || network !== NETWORK.toLowerCase()) {
                throw new ApiError(400, 'bad_request', 'Network does not match this API instance');
            }
            try {
                const decoded = bech32.decode(address, 100);
                const bytes = bech32.fromWords(decoded.words);
                const header = bytes[0];
                if (address !== address.toLowerCase() || decoded.prefix !== (network === 'mainnet' ? 'stake' : 'stake_test') ||
                    bytes.length !== 29 || ![0xe0, 0xf0].includes(header & 0xf0) || (header & 0x0f) !== (network === 'mainnet' ? 1 : 0)) {
                    throw new Error('Invalid reward address');
                }
            } catch {
                throw new ApiError(400, 'bad_request', 'Invalid reward address for network');
            }
            const rows = await fetchKoios('account_info', 'POST', JSON.stringify({ _stake_addresses: [address] }), {
                beforeStart: (earliest) => {
                    if (earliest && earliest > Date.now() + 1000) throw new ApiError(503, 'provider_busy', 'Stake provider is rate limited');
                }
            });
            if (!Array.isArray(rows) || rows.length > 1) throw new Error('Invalid stake provider response');
            if (!rows.length) {
                res.status(404).json({ code: 'stake_account_not_found', message: 'Stake account not found' });
                return;
            }
            const row = rows[0];
            if (!row || row.stake_address !== address || !['registered', 'not registered'].includes(row.status) ||
                !(row.delegated_pool === null || (typeof row.delegated_pool === 'string' && row.delegated_pool.length > 0))) {
                throw new Error('Invalid stake provider response');
            }
            res.json({ stake_address: row.stake_address, status: row.status, delegated_pool: row.delegated_pool });
        } catch (error: any) {
            if (error instanceof ApiError) return next(error);
            if (error?.status === 429) {
                // Koios documents a 60-second ban even when it omits Retry-After.
                observeKoiosHeaders(new Headers({ 'Retry-After': '60' }));
                return next(new ApiError(503, 'provider_busy', 'Stake provider is rate limited'));
            }
            next(new ApiError(502, 'provider_error', 'Stake provider lookup failed'));
        }
    }
}

export default StakeAccountRoute;
