type ScannerApp = typeof import('./scanner.app');

const isSelfHostedScannerRuntime = () => {
    return process.env.KORA_SCANNER_DEFER_IMPORTS?.toLowerCase() === 'true';
};

const isFunctionUrlEvent = (event: any): boolean => Boolean(event?.requestContext?.http);

// Keep the entrypoint logger independent of the runtime imports that can fail here.
const logScannerFailure = (error: unknown, bootstrap: boolean) => {
    const message = error instanceof Error ? error.message : `${error}`;
    const stack = error instanceof Error ? error.stack : undefined;
    console.error(JSON.stringify({
        category: 'ERROR',
        event: bootstrap ? 'scannerLambda.bootstrapFailure' : 'scannerLambda.error',
        message: `${bootstrap ? 'Scanner bootstrap failed' : 'Error in scanner lambda'}: ${message}`,
        stack
    }));
};

const buildScannerFailureResponse = (event: any, bootstrap: boolean) => {
    if (!isFunctionUrlEvent(event)) return undefined;
    return {
        isBase64Encoded: false,
        statusCode: 500,
        headers: {
            'content-type': 'application/json'
        },
        body: JSON.stringify({ message: bootstrap ? 'Scanner bootstrap failed' : 'Scanner execution failed' })
    };
};

const validateScannerEnvironment = async () => {
    const { validatePlaintextStartup } = await import('../utils/startupEnvironment');
    return validatePlaintextStartup();
};

export const lambdaHandler = async (event: any, context: any) => {
    let bootstrap = true;
    try {
        await validateScannerEnvironment();
        const { lambdaHandler: scannerLambdaHandler } = await import('./scanner.app');
        bootstrap = false;
        return await scannerLambdaHandler(event, context);
    } catch (error) {
        const selfHosted = isSelfHostedScannerRuntime();
        if (selfHosted || !bootstrap) logScannerFailure(error, bootstrap);
        if (!selfHosted) throw error;
        return buildScannerFailureResponse(event, bootstrap);
    }
};

export const Internal = {
    checkRollback: async (...args: Parameters<ScannerApp['Internal']['checkRollback']>) => {
        await validateScannerEnvironment();
        const { Internal: scannerInternal } = await import('./scanner.app');
        return scannerInternal.checkRollback(...args);
    },
    processRollback: async (...args: Parameters<ScannerApp['Internal']['processRollback']>) => {
        await validateScannerEnvironment();
        const { Internal: scannerInternal } = await import('./scanner.app');
        return scannerInternal.processRollback(...args);
    },
    processReindex: async (...args: Parameters<ScannerApp['Internal']['processReindex']>) => {
        await validateScannerEnvironment();
        const { Internal: scannerInternal } = await import('./scanner.app');
        return scannerInternal.processReindex(...args);
    },
    scan: async (...args: Parameters<ScannerApp['Internal']['scan']>) => {
        await validateScannerEnvironment();
        const { Internal: scannerInternal } = await import('./scanner.app');
        return scannerInternal.scan(...args);
    }
};
