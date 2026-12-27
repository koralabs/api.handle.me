import { defineConfig } from '@playwright/test';

if (!['preview', 'preprod'].includes(process.env.NETWORK)) throw new Error('Set NETWORK to preview or preprod; guest browser tests use loopback only');

export default defineConfig({
    testDir: '.',
    // Use an opt-in suffix so Jest's default .spec/.test discovery never runs Chromium.
    testMatch: 'guest-docs.journey.mjs',
    outputDir: '../tmp/guest-browser',
    timeout: 45000,
    workers: 1,
    retries: 0,
    use: {
        browserName: 'chromium',
        serviceWorkers: 'block',
        acceptDownloads: true,
        screenshot: 'only-on-failure',
        launchOptions: {
            args: ['--disable-background-networking', '--no-proxy-server', '--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
        }
    }
});
