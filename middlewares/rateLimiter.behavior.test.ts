import express from 'express';
import request from 'supertest';

describe('API rate limiter whitelist', () => {
    async function appWithWhitelist(keys: string, enabled = true) {
        const env = process.env;
        process.env = { ...env, WHITELISTED_API_KEYS: keys, RATE_LIMITER_ENABLED: String(enabled) };
        const app = express();
        try {
            await jest.isolateModulesAsync(async () => {
                const { default: limiter } = await import('./rateLimiter.middleware');
                const { default: errors } = await import('./error.middleware');
                app.use(limiter);
                app.get('/', (_req, res) => res.status(200).json({ ok: true }));
                app.use(errors);
            });
        } finally {
            process.env = env;
        }
        return app;
    }

    async function responses(app: express.Express, key?: string) {
        const result = [];
        for (let i = 0; i < 6; i++) {
            const call = request(app).get('/');
            if (key !== undefined) call.set('api-key', key);
            result.push(await call);
        }
        return result;
    }

    // Invariant: only a complete configured entry bypasses the active limiter.
    // Negative control: raw whitelist.includes(header) lets the substring through on request six.
    it.each(['alpha', 'one , secret', 'other', ''])('limits a non-entry header %j', async (key) => {
        const app = await appWithWhitelist(' alpha-secret-one , secret-two ');
        const result = await responses(app, key);
        expect(result.slice(0, 5).map(r => r.status)).toEqual([200, 200, 200, 200, 200]);
        expect(result[5].status).toBe(429);
        expect(result[5].body).toEqual(expect.objectContaining({ error: 'rate_limited' }));
        expect(result[5].headers['retry-after']).toBe('1');
    });

    it('limits a missing key and an empty configured whitelist', async () => {
        const result = await responses(await appWithWhitelist(' , '));
        expect(result[5].status).toBe(429);
        expect(result[5].body).toEqual(expect.objectContaining({ error: 'rate_limited' }));
    });

    it('bypasses the limiter for an exact trimmed configured entry', async () => {
        const result = await responses(await appWithWhitelist(' alpha-secret-one , secret-two '), 'secret-two');
        expect(result.map(r => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
        expect(result[5].body).toEqual({ ok: true });
    });

    it('does not limit requests when disabled', async () => {
        const result = await responses(await appWithWhitelist('', false));
        expect(result.map(r => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
    });
});
