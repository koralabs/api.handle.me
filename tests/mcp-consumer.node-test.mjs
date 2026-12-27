import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import fixture from './valkey-harness.cjs';

const network = process.env.NETWORK ?? 'preview';
assert.ok(network === 'preview' || network === 'preprod', 'MCP consumer fixtures require preview or preprod');
assert.equal(process.env.API_TEST_VALKEY_RECEIPT, undefined, 'the journey must own its fixture');
Object.assign(process.env, {
    NETWORK: network, NODE_ENV: 'test', IS_LOCAL: 'true', API_TEST_MODE: 'integration',
    ENABLE_OGMIOS_SCANNING: 'false', USE_LAMBDA_SCANNER: 'false',
    REDIS_HOST: '127.0.0.1', REDIS_PORT: '6380', REDIS_USE_TLS: 'false',
    UTXO_SCHEMA_VERSION: '1', INDEX_SCHEMA_VERSION: '1',
    KORA_OBJECT_STORE: 'r2', R2_ENDPOINT: 'http://127.0.0.1',
    R2_ACCESS_KEY_ID: 'fixture', R2_SECRET_ACCESS_KEY: 'fixture',
    SNAPSHOT_BASE_URL: 'http://127.0.0.1'
});

// A real client must discover the tool and distinguish tool errors from indexed read states.
// A status-blind client would misreport a maintenance miss as ordinary absence and accept stale data.
test(`MCP client discovers Handle resolution and recovers from maintenance (${network})`, { timeout: 60000 }, async () => {
    await fixture.start();
    try {
        const { default: App } = await import('../app.ts');
        const { HandlesRepository } = await import('../repositories/handlesRepository.ts');
        const { RedisHandlesStore } = await import('../stores/redis/index.ts');
        const { bech32FromHex, LockedLambdaReason } = await import('@koralabs/kora-labs-common');
        const repo = new HandlesRepository(new RedisHandlesStore());
        await repo.initialize();
        try {
            const name = 'mcp-orbit42';
            const asset = `000de140${Buffer.from(name).toString('hex')}`;
            const policy = 'f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a';
            const address = bech32FromHex(`60${'ab'.repeat(28)}`, true);
            const tx = '42'.repeat(32);
            const slot = 20_000_000;
            const legendary = { name: '1', hex: '31' }; // Legacy unlabelled asset; not mintable by current name rules.
            // Only the upstream observation and cursor are seeded, not the Handle or tool response.
            const observed = [{ hex: asset, index: 2 }, { hex: legendary.hex, index: 3 }];
            repo.addUTxOsWithMintDataAndUpdateIndexes(observed.map(({ hex, index }) => ({
                id: `${tx}#${index}`, tx_id: tx, index, slot, blockHash: '53'.repeat(32), blockNum: 17,
                address, lovelace: 2_000_000, handles: [[policy, [hex]]], mint: [[policy, [hex]]], metadata: {}
            })));
            repo.setMetrics({ currentSlot: slot, lastSlot: slot });

            const app = await new App({ disableOgmios: true }).initialize();
            const server = createServer(app.getServer()).listen(0, '127.0.0.1');
            const client = new Client({ name: 'local-handle-consumer', version: '1.0.0' });
            try {
                await once(server, 'listening');
                const endpoint = new URL(`http://127.0.0.1:${server.address().port}/mcp`);
                await client.connect(new StreamableHTTPClientTransport(endpoint));
                assert.equal(client.getServerVersion()?.name, 'api.handle.me');
                const { tools } = await client.listTools();
                const resolution = tools.find(({ name }) => name === 'get_handle');
                assert.ok(resolution, 'the MCP tool catalog must advertise Handle resolution');
                assert.deepEqual(resolution.inputSchema.required, ['handle']);
                assert.equal(resolution.inputSchema.properties.handle.type, 'string');
                assert.equal(resolution.inputSchema.properties.hex.type, 'boolean');
                const lookup = (args) => client.callTool({ name: resolution.name, arguments: args });
                const decode = (result) => {
                    assert.notEqual(result.isError, true);
                    assert.equal(result.content[0]?.type, 'text');
                    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
                    return result.structuredContent;
                };

                const missing = { handle: 'not-minted-42' };
                for (const args of [missing, { handle: '***' }]) {
                    assert.deepEqual(decode(await lookup(args)), { status: 200, handle: null });
                    assert.deepEqual(decode(await client.callTool({ name: 'get_handle_utxo', arguments: args })), { status: 200, utxo: null });
                }
                for (const args of [{}, { handle: '' }, { handle: 42 }]) {
                    const invalid = await lookup(args);
                    assert.equal(invalid.isError, true, 'invalid tool arguments must not appear to be lookup misses');
                    assert.equal(invalid.structuredContent, undefined);
                    assert.deepEqual(invalid.content, [{ type: 'text', text: '`handle` must be a non-empty string' }]);
                }
                const legacyLookup = decode(await lookup({ handle: legendary.name }));
                assert.equal(legacyLookup.status, 200);
                assert.deepEqual({
                    name: legacyLookup.handle?.name, hex: legacyLookup.handle?.hex,
                    utxo: legacyLookup.handle?.utxo, ada: legacyLookup.handle?.resolved_addresses.ada
                }, { ...legendary, utxo: `${tx}#3`, ada: address });

                repo.setMetrics({ lockLambdas: LockedLambdaReason.REINDEX });
                assert.deepEqual(decode(await lookup(missing)), { status: 503, handle: null });
                const query = { handle: asset, hex: true };
                const maintenance = decode(await lookup(query));
                assert.equal(maintenance.status, 503);
                assert.equal(maintenance.handle?.utxo, `${tx}#2`);

                repo.setMetrics({ lockLambdas: LockedLambdaReason.UNLOCKED });
                const resolved = decode(await lookup(query));
                assert.equal(resolved.status, 200);
                assert.ok(resolved.handle, 'the discovered tool must resolve the exact owner asset');
                assert.deepEqual({
                    name: resolved.handle.name, hex: resolved.handle.hex, policy: resolved.handle.policy,
                    utxo: resolved.handle.utxo, ada: resolved.handle.resolved_addresses.ada
                }, { name, hex: asset, policy, utxo: `${tx}#2`, ada: address });
                assert.deepEqual(decode(await lookup(missing)), { status: 200, handle: null });
            } finally {
                await client.close();
                await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
            }
        } finally {
            repo.destroy();
        }
    } finally {
        fixture.stop();
    }
});
