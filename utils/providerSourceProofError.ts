export class ProviderSourceProofError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ProviderSourceProofError';
    }
}
