export {};

const ORIGINAL_ENV = { ...process.env };

describe('Scanner lambda bootstrap', () => {
    beforeEach(() => {
        jest.resetModules();
        jest.clearAllMocks();
        process.env = { ...ORIGINAL_ENV };
    });

    afterAll(() => {
        process.env = ORIGINAL_ENV;
    });

    it('validates plaintext before loading scanner app exports', async () => {
        let appLoaded = false;
        let hydrated = false;
        const lambdaResult = { statusCode: 200 };
        const rollbackResult = { ok: true };
        const hydrateKmsEnvironment = jest.fn().mockImplementation(async () => {
            hydrated = true;
        });
        const lambdaHandler = jest.fn().mockImplementation(async () => {
            if (!hydrated) {
                throw new Error('scanner app loaded before hydration');
            }
            return lambdaResult;
        });
        const checkRollback = jest.fn().mockImplementation(async () => {
            if (!hydrated) {
                throw new Error('scanner internals loaded before hydration');
            }
            return rollbackResult;
        });

        jest.doMock('@koralabs/kora-labs-common/aws', () => ({ hydrateKmsEnvironment }));
        jest.doMock('./scanner.app', () => {
            appLoaded = true;
            return {
                lambdaHandler,
                Internal: {
                    checkRollback,
                    processRollback: jest.fn(),
                    processReindex: jest.fn(),
                    scan: jest.fn()
                }
            };
        });

        let scannerModule: any;
        await jest.isolateModulesAsync(async () => {
            scannerModule = await import('./scanner');
        });

        expect(appLoaded).toBe(false);
        await expect(scannerModule.lambdaHandler({} as any, {} as any)).resolves.toEqual(lambdaResult);
        await expect(scannerModule.Internal.checkRollback({ currentSlot: 1 } as any)).resolves.toEqual(rollbackResult);
        expect(appLoaded).toBe(true);
        expect(hydrateKmsEnvironment).toHaveBeenCalledTimes(2);
    });

    // A loaded application error must surface once as execution, not look like a failed import.
    // The old wrapper reports bootstrap for both self-hosted execution cases and misses the other one.
    it.each([
        { phase: 'bootstrap', selfHosted: true, http: true },
        { phase: 'execution', selfHosted: true, http: true },
        { phase: 'execution', selfHosted: true, http: false },
        { phase: 'execution', selfHosted: false, http: false },
    ])('classifies $phase failure once (self-hosted: $selfHosted, HTTP: $http)', async ({ phase, selfHosted, http }) => {
        if (selfHosted) process.env.KORA_SCANNER_DEFER_IMPORTS = 'true';
        else delete process.env.KORA_SCANNER_DEFER_IMPORTS;
        const bootstrap = phase === 'bootstrap';
        const failure = new Error(bootstrap ? 'scanner import boom' : 'scanner execution fixture failed');
        const hydrateKmsEnvironment = jest.fn().mockResolvedValue([]);
        const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

        jest.doMock('@koralabs/kora-labs-common/aws', () => ({ hydrateKmsEnvironment }));
        jest.doMock('./scanner.app', () => {
            if (bootstrap) throw failure;
            return { lambdaHandler: async () => { throw failure; } };
        });

        try {
            const scanner = await import('./scanner');
            const invocation = scanner.lambdaHandler(http ? { requestContext: { http: {} } } : {}, {});
            if (!selfHosted) {
                await expect(invocation).rejects.toBe(failure);
            } else if (http) {
                await expect(invocation).resolves.toEqual({
                    isBase64Encoded: false,
                    statusCode: 500,
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ message: bootstrap ? 'Scanner bootstrap failed' : 'Scanner execution failed' })
                });
            } else {
                await expect(invocation).resolves.toBeUndefined();
            }
            expect(hydrateKmsEnvironment).toHaveBeenCalledTimes(1);
            expect(consoleError.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([{
                category: 'ERROR',
                event: bootstrap ? 'scannerLambda.bootstrapFailure' : 'scannerLambda.error',
                message: `${bootstrap ? 'Scanner bootstrap failed' : 'Error in scanner lambda'}: ${failure.message}`,
                stack: failure.stack
            }]);
        } finally {
            consoleError.mockRestore();
        }
    });

    it('turns self-hosted function-url aws import failures into 500 responses', async () => {
        process.env.KORA_SCANNER_DEFER_IMPORTS = 'true';
        const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

        jest.doMock('@koralabs/kora-labs-common/aws', () => {
            throw new Error('aws import boom');
        });
        jest.doMock('./scanner.app', () => ({
            lambdaHandler: jest.fn(),
            Internal: {
                checkRollback: jest.fn(),
                processRollback: jest.fn(),
                processReindex: jest.fn(),
                scan: jest.fn()
            }
        }));

        let scannerModule: any;
        await jest.isolateModulesAsync(async () => {
            scannerModule = await import('./scanner');
        });

        try {
            await expect(scannerModule.lambdaHandler({ requestContext: { http: {} } } as any, {} as any)).resolves.toEqual({
                isBase64Encoded: false,
                statusCode: 500,
                headers: {
                    'content-type': 'application/json'
                },
                body: JSON.stringify({ message: 'Scanner bootstrap failed' })
            });
            expect(consoleError).toHaveBeenCalledTimes(1);
            expect(consoleError.mock.calls[0][0]).toContain('scannerLambda.bootstrapFailure');
            expect(consoleError.mock.calls[0][0]).toContain('aws import boom');
        } finally {
            consoleError.mockRestore();
        }
    });

    // The retired crypto flag must not classify runtime or suppress bootstrap failures.
    // Restoring the KORA_KMS_DISABLED condition turns this rejection into an empty result.
    it('does not use the dead KMS flag to classify scanner runtime', async () => {
        delete process.env.KORA_SCANNER_DEFER_IMPORTS;
        process.env.KORA_KMS_DISABLED = 'true';
        jest.doMock('@koralabs/kora-labs-common/aws', () => ({ hydrateKmsEnvironment: jest.fn().mockResolvedValue([]) }));
        jest.doMock('./scanner.app', () => { throw new Error('scanner import boom'); });
        const scanner = await import('./scanner');
        await expect(scanner.lambdaHandler({} as any, {} as any)).rejects.toThrow('scanner import boom');
    });

    it('keeps throwing bootstrap failures outside self-hosted scanner runtime', async () => {
        const hydrateKmsEnvironment = jest.fn().mockResolvedValue([]);

        jest.doMock('@koralabs/kora-labs-common/aws', () => ({ hydrateKmsEnvironment }));
        jest.doMock('./scanner.app', () => {
            throw new Error('scanner import boom');
        });

        let scannerModule: any;
        await jest.isolateModulesAsync(async () => {
            scannerModule = await import('./scanner');
        });

        await expect(scannerModule.lambdaHandler({ requestContext: { http: {} } } as any, {} as any)).rejects.toThrow('scanner import boom');
        expect(hydrateKmsEnvironment).toHaveBeenCalledTimes(1);
    });
});
