import type * as Storage from './snapshotAdmission';

const sent = 1_800_000_000_000;
const date = new Date(sent).toUTCString();
const deadline = new Date(sent + 90_000).toUTCString();
const url = 'https://fixture.invalid/current';
let storage: typeof Storage;
let wire: jest.SpiedFunction<typeof fetch>;

beforeEach(() => {
    jest.useFakeTimers({ now: sent + 30_000 });
    jest.isolateModules(() => { storage = require('./snapshotAdmission'); });
    wire = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('published'));
});
afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });

// A fast client must not reduce provider time. Check the last blocked millisecond and first allowed dispatch.
it.each<[string, Record<string, string>, number, number]>([
    ['dated 429', { date, 'retry-after': deadline }, 429, 90_000],
    ['exhausted 200', { date, 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000090' }, 200, 90_000],
    ['epoch milliseconds', { date, 'ratelimit-reset': '1800000090000' }, 503, 90_000],
    ['slow client', { date, 'retry-after': deadline }, 429, 120_000],
    ['relative without Date', { 'ratelimit-reset': '7' }, 429, 7_000],
    ['longer body', { date, 'retry-after': deadline }, 429, 150_000],
    ['forward clock jump', { 'retry-after': '90' }, 429, 90_000]
])('%s: longest known wait controls the wire', async (kind, headers, status, hold) => {
    if (kind === 'slow client') jest.setSystemTime(sent - 30_000);
    wire.mockResolvedValueOnce(new Response(kind === 'longer body' ? '{"retry_after":150}' : '{}', { status, headers }));
    await storage.fetchSnapshot(url);
    if (kind === 'forward clock jump') jest.setSystemTime(sent + 600_000);
    jest.advanceTimersByTime(hold - 1);
    await expect(storage.fetchSnapshot(url)).rejects.toMatchObject({ retryAfterMs: 1 });
    expect(wire).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    expect(await (await storage.fetchSnapshot(url)).text()).toBe('published');
});

// A shorter hint cannot resolve an unknown absolute instruction or a lost error body.
it.each<[string, Record<string, string>, number]>([
    ['missing Date', { 'retry-after': deadline }, 429],
    ['invalid Date', { date: 'invalid', 'retry-after': deadline }, 503],
    ['duplicate Date', { date: `${date}, ${date}`, 'retry-after': deadline }, 429],
    ['exhausted without Date', { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000090' }, 200],
    ['unreadable body', { 'retry-after': '120' }, 429],
    ['incomplete JSON', { 'retry-after': '120' }, 429]
])('%s: no later dispatch or finite clearance', async (kind, headers, status) => {
    const response = new Response(kind === 'incomplete JSON' ? '{' : '{"retry_after":2}', { status, headers });
    if (kind === 'unreadable body') jest.spyOn(response, 'text').mockRejectedValue(new Error('truncated'));
    wire.mockResolvedValueOnce(response);
    if (kind === 'unreadable body' || kind === 'incomplete JSON') await expect(storage.fetchSnapshot(url)).rejects.toThrow();
    else await storage.fetchSnapshot(url);
    jest.advanceTimersByTime(86_401_000);
    await expect(storage.fetchSnapshot(url)).rejects.toThrow('Snapshot storage wait unresolved');
    expect(wire).toHaveBeenCalledTimes(1);
});
