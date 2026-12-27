import { expect, test as base } from '@playwright/test';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { parse } from 'yaml';

const docsPaths = new Set([
    '/', '/openapi.json', '/swagger', '/swagger/', '/swagger/swagger.yml',
    '/swagger/swagger-ui-init.js', '/swagger/swagger-ui.css', '/swagger/swagger-ui-bundle.js',
    '/swagger/swagger-ui-standalone-preset.js', '/assets/favicon.ico'
]);
const knownHandle = 'my.handle';
const exampleAda = 'addr1e00000000000000000000000000000000000001';
const isDocs = (method, url) => method === 'GET' && !url.search && docsPaths.has(url.pathname);

const test = base.extend({
    docs: async ({ context, page }, use, info) => {
        Object.assign(process.env, {
            NODE_ENV: 'test', API_TEST_MODE: 'unit', IS_LOCAL: 'true',
            ENABLE_OGMIOS_SCANNING: 'false', USE_LAMBDA_SCANNER: 'false',
            KORA_OBJECT_STORE: 'r2', R2_ENDPOINT: 'http://127.0.0.1',
            R2_ACCESS_KEY_ID: 'test-only', R2_SECRET_ACCESS_KEY: 'test-only'
        });
        // Initialize the real router. Do not call App.listen(), which initializes the scanner/store.
        const { default: App } = await import('../app.ts');
        const handle = (await new App({ disableOgmios: true }).initialize()).getServer();
        const traffic = [], refused = [], faults = [], pauses = new Set();
        let origin;
        const server = createServer((req, res) => {
            const url = new URL(req.url, origin);
            if (url.origin !== origin || !isDocs(req.method, url)) {
                refused.push(`listener: ${req.method} ${url.pathname}`);
                res.writeHead(403).end();
                return;
            }
            res.on('finish', () => traffic.push({ path: url.pathname, status: res.statusCode, type: res.getHeader('content-type') }));
            handle(req, res);
        });
        try {
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
            origin = `http://127.0.0.1:${server.address().port}`;
            const session = await context.newCDPSession(page);
            // Request-stage interception checks each hop, including redirects and download requests.
            session.on('Fetch.requestPaused', pause => {
                const { request, requestId } = pause;
                const url = new URL(request.url);
                const allowed = url.origin === origin && isDocs(request.method, url);
                if (!allowed && url.origin === origin) refused.push(`browser: ${request.method} ${url.pathname}`);
                const operation = (allowed ? session.send('Fetch.continueRequest', { requestId })
                    : session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }))
                    .catch(error => {
                        if (!allowed && pause.redirectedRequestId === undefined && /\bInvalid InterceptionId\b/.test(error.message)) return;
                        faults.push(`${request.method} ${allowed ? url.pathname : '[denied]'}: ${error.message}`);
                    });
                pauses.add(operation);
                void operation.finally(() => pauses.delete(operation));
            });
            await context.routeWebSocket('**/*', socket => socket.close());
            await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
            await use({ origin, traffic });
        } finally {
            await Promise.all(pauses);
            const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
            server.closeAllConnections();
            await closed;
            await info.attach('loopback-traffic', { body: JSON.stringify({ traffic, refused, faults }, null, 2), contentType: 'application/json' });
            expect(refused, 'no operational or out-of-scope API route attempted').toEqual([]);
            expect(faults, 'no ambiguous browser continuation').toEqual([]);
            expect(traffic.filter(({ path, status }) => status >= 400 || (status >= 300 && status < 400 && status !== 304 && !(path === '/swagger' && status === 301)))).toEqual([]);
        }
    }
});

async function openCatalog(page, origin) {
    const response = await page.goto(`${origin}/`);
    expect(response?.status()).toBe(200);
    await expect(page.getByRole('heading', { name: 'api.handle.me', exact: true })).toBeVisible();
}

// Removing the required marker, changing a parameter, hiding a schema field or losing the deep link breaks this UI journey.
test('Swagger browse: required Handle parameter, response example, schema, and reload', async ({ page, docs }) => {
    await openCatalog(page, docs.origin);
    const swagger = page.getByRole('link', { name: 'Swagger UI', exact: true });
    await expect(swagger).toBeVisible();
    await expect(swagger).toHaveAttribute('href', '/swagger');
    await swagger.click();
    await expect(page).toHaveURL(`${docs.origin}/swagger/`);
    await expect(page.getByRole('heading', { name: /Handles Public API/ })).toBeVisible();

    const group = page.getByRole('heading', { name: /^handles(?:\s|$)/i, level: 3 });
    await expect(group).toBeVisible();
    const operation = page.locator('.opblock.opblock-get').filter({ has: page.getByText('/handles/{handle}', { exact: true }) });
    if (!(await operation.isVisible())) await group.getByRole('button').click();
    const expand = operation.locator('button.opblock-summary-control');
    await expect(expand).toBeVisible();
    await expect(expand).toBeEnabled();
    await expect(expand).toHaveAttribute('aria-expanded', 'false');
    await expand.click();

    const parameters = async () => {
        await expect(expand).toHaveAttribute('aria-expanded', 'true');
        const handle = operation.getByRole('row').filter({ hasText: 'The Handle name' });
        const hex = operation.getByRole('row').filter({ hasText: 'including asset label' });
        await expect(handle.locator('.parameter__name.required').getByText('*', { exact: true }), 'visible required marker for handle').toBeVisible();
        await expect(handle).toHaveText('handle * string (path) The Handle name', { useInnerText: true });
        await expect(hex).toBeVisible();
        const hexText = (await hex.innerText()).replace(/\s+/g, ' ').trim().replace(/ -- true false$/, '');
        expect(hexText).toBe('hex boolean (query) Set to true if the {handle} is in hex form (full asset name hex, including asset label)');
    };
    await parameters();
    const operationUrl = `${docs.origin}/swagger/#/handles/get_handles__handle_`;
    await expect(page).toHaveURL(operationUrl);

    const successful = operation.getByRole('row').filter({ has: page.getByText('Successful operation', { exact: true }) });
    await expect(successful.getByText('200', { exact: true })).toBeVisible();
    const exampleTab = successful.getByRole('tab', { name: 'Example Value', exact: true });
    await expect(exampleTab).toBeVisible();
    await expect(exampleTab).toBeEnabled();
    await exampleTab.click();
    const example = successful.getByRole('tabpanel').locator('pre');
    await expect(example).toBeVisible();
    expect(JSON.parse(await example.innerText())).toMatchObject({ name: knownHandle, resolved_addresses: { ada: exampleAda } });

    const schemas = page.getByRole('button', { name: 'Schemas', exact: true });
    const model = page.locator('#model-Handle');
    await expect(schemas).toBeVisible();
    if (!(await model.isVisible())) await schemas.click();
    const modelToggle = model.getByRole('button', { name: 'Handle', exact: true });
    await expect(modelToggle).toBeVisible();
    await expect(modelToggle).toBeEnabled();
    if (!(await model.getByText('resolved_addresses', { exact: true }).first().isVisible())) await modelToggle.click();
    for (const field of ['hex', 'resolved_addresses']) await expect(model.getByText(field, { exact: true }).first()).toBeVisible();
    await expect(page).toHaveURL(operationUrl);

    expect([200, 304]).toContain((await page.reload())?.status());
    await expect(page).toHaveURL(operationUrl);
    await parameters(); // The deep link must restore the open operation without another click.
    const swaggerDocuments = docs.traffic.filter(({ path }) => path === '/swagger/').map(({ status }) => status);
    expect(swaggerDocuments).toHaveLength(2);
    expect(swaggerDocuments[0]).toBe(200);
    expect([200, 304]).toContain(swaggerDocuments[1]);
});

// Incorrect links, broken Back, a non-download YAML response or drift from the browser-visible JSON fail independently.
test('Catalog: read JSON, return with browser Back, and download equivalent YAML', async ({ page, docs }, info) => {
    await openCatalog(page, docs.origin);
    const json = page.getByRole('link', { name: 'OpenAPI spec (JSON)', exact: true });
    const yaml = page.getByRole('link', { name: 'OpenAPI spec (YAML)', exact: true });
    await expect(json).toBeVisible();
    await expect(yaml).toBeVisible();
    await expect(json).toHaveAttribute('href', '/openapi.json');
    await json.click();
    await expect(page).toHaveURL(`${docs.origin}/openapi.json`);
    const rendered = page.locator('pre');
    await expect(rendered).toBeVisible();
    const contract = JSON.parse(await rendered.innerText());
    expect(contract).toMatchObject({ openapi: '3.0.3', info: { title: 'Handles Public API', version: expect.stringMatching(/^\d+\.\d+\.\d+$/) }, servers: [{ url: 'https://api.handle.me' }] });
    const getHandle = contract.paths['/handles/{handle}'].get;
    expect(getHandle.parameters).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'handle', in: 'path', required: true, schema: { type: 'string' } }),
        expect.objectContaining({ name: 'hex', in: 'query', required: false, schema: { type: 'boolean' } })
    ]));
    expect(getHandle.responses['200'].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/Handle' });
    expect(contract.components.schemas.Handle.properties.name.example).toBe(knownHandle);

    await page.goBack();
    await expect(page).toHaveURL(`${docs.origin}/`);
    await expect(page.getByRole('heading', { name: 'api.handle.me', exact: true })).toBeVisible();
    await expect(json).toBeVisible();
    await expect(yaml).toBeVisible();
    await expect(yaml).toHaveAttribute('href', '/swagger/swagger.yml');
    const [download] = await Promise.all([page.waitForEvent('download'), yaml.click()]);
    expect(download.url()).toBe(`${docs.origin}/swagger/swagger.yml`);
    expect(download.suggestedFilename()).toBe('swagger.yml');
    expect(await download.failure()).toBeNull();
    const file = info.outputPath('swagger.yml');
    await download.saveAs(file);
    expect(parse(await readFile(file, 'utf8')), 'downloaded YAML must match browser-visible JSON').toEqual(contract);
    await expect(page).toHaveURL(`${docs.origin}/`);
    await expect(yaml).toBeVisible();
    for (const [path, mime] of [['/openapi.json', /^application\/json\b/], ['/swagger/swagger.yml', /^application\/yaml\b/]]) {
        expect(docs.traffic.filter(entry => entry.path === path)).toEqual([{ path, status: 200, type: expect.stringMatching(mime) }]);
    }
});
