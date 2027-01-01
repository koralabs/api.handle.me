import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import { admitSnapshotClient, fetchSnapshot } from './snapshotAdmission';

// The stale-age probe and subsequent clients must share the longest hold. Without
// transport admission the next client sees the synthetic success immediately.
it('defers public reads and a fresh SDK client until the longest storage wait expires', async () => {
    const now = jest.spyOn(performance, 'now').mockReturnValue(0);
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('published'));
    const client = (statusCode: number) => admitSnapshotClient(new S3Client({
        region: 'auto', endpoint: 'https://fixture.invalid', maxAttempts: 1,
        credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' },
        requestHandler: { handle: async () => ({ response: {
            statusCode, headers: statusCode === 429 ? { 'retry-after': '3' } : { 'content-type': 'application/octet-stream' },
            body: Readable.from([Buffer.from(statusCode === 429 ? '{"retry_after":10}' : 'published')])
        } }) }
    }));
    const read = () => new GetObjectCommand({ Bucket: 'fixture', Key: 'current' });
    try {
        await expect(client(429).send(read())).rejects.toMatchObject({ $metadata: { httpStatusCode: 429 } });
        now.mockReturnValue(9999);
        await expect(fetchSnapshot('https://fixture.invalid/current')).rejects.toMatchObject({ retryAfterMs: 1 });
        await expect(client(200).send(read())).rejects.toMatchObject({ retryAfterMs: 1 });
        expect(fetchSpy).not.toHaveBeenCalled();
        now.mockReturnValue(10000);
        expect(await (await fetchSnapshot('https://fixture.invalid/current')).text()).toBe('published');
        expect(await (await client(200).send(read())).Body?.transformToString()).toBe('published');
    } finally {
        fetchSpy.mockRestore();
        now.mockRestore();
    }
});
