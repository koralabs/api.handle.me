import type { S3Client } from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import { createProviderLimiter } from './koiosRateLimit';

// One quota lane per loaded snapshot module, independent of Koios and Blockfrost.
const storage = createProviderLimiter();
let indeterminate = false;
let readingErrors = 0;

export function assertSnapshotAdmission() {
    const retryAfterMs = Math.ceil(storage.notBefore - performance.now());
    if (indeterminate || readingErrors) throw new Error('Snapshot storage wait unresolved');
    if (retryAfterMs > 0) throw Object.assign(new Error('Snapshot storage deferred'), { retryAfterMs });
}

async function observe(status: number, headers: Headers, readError: () => Promise<string>) {
    // Only absolute signals require a single canonical provider Date. Track elapsed
    // time monotonically so a later wall-clock correction cannot clear a hold.
    const headerWait = storage.observeHeaders(headers, performance.now(), (at) => {
        const date = headers.get('date');
        const sent = Date.parse(date ?? '');
        if (!Number.isFinite(at) || !Number.isFinite(sent) || new Date(sent).toUTCString() !== date) {
            indeterminate = true;
            return undefined;
        }
        return Math.max(0, at - Math.min(sent, Date.now()));
    });
    const exhausted = headers.get('x-ratelimit-remaining')?.trim() === '0';
    let limited = status === 429 || exhausted;
    let bodyWait: number | undefined;
    readingErrors++;
    try {
        if (status >= 400) {
            const text = await readError();
            limited ||= /<Code>\s*(SlowDown|Throttling|TooManyRequests)\s*<\/Code>/i.test(text);
            if (text.trimStart().startsWith('{')) {
                const body = JSON.parse(text);
                bodyWait = storage.observeBody(body, performance.now());
            }
        }
    } catch (error) {
        // A failed acquisition may hide a longer body hint than the header floor.
        indeterminate = true;
        throw error;
    } finally {
        if (limited && !(headerWait || bodyWait)) indeterminate = true;
        readingErrors--;
    }
}

// Inspect the raw HTTP response before the SDK converts errors and drops reset headers.
export function admitSnapshotClient(client: S3Client) {
    const transport = client.config.requestHandler;
    const send = transport.handle.bind(transport);
    transport.handle = async (request, options) => {
        assertSnapshotAdmission();
        const output = await send(request, options);
        const { response } = output;
        await observe(response.statusCode, new Headers(response.headers), async () => {
            const chunks: Buffer[] = [];
            for await (const chunk of response.body) chunks.push(Buffer.from(chunk));
            const bytes = Buffer.concat(chunks);
            // Only replay response bytes to the SDK parser, never the HTTP request.
            response.body = Readable.from([bytes]);
            return bytes.toString('utf8');
        });
        return output;
    };
    return client;
}

export async function fetchSnapshot(url: string) {
    assertSnapshotAdmission();
    const response = await fetch(url, { redirect: 'manual' });
    await observe(response.status, response.headers, () => response.text());
    return response;
}
