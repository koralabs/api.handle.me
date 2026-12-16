import { HashDataType } from '@valkey/valkey-glide';
import { RedisHandlesStore } from './index';

type Result = { command: string; args: any[]; value: any };

/**
 * Synchronous pipeline semantics for a private scanner projection. A concrete
 * subclass must route every command to private state; this class does not stage
 * keys or publish anything on its own.
 */
export abstract class ProjectionStore extends RedisHandlesStore {
    private frames: Result[][] = [];

    public pipeline(commands: CallableFunction, scannerLeaseOwner?: string): any[] {
        if (scannerLeaseOwner) throw new Error('A projection pipeline cannot publish a scanner batch');
        if (RedisHandlesStore._pipeline !== undefined) throw new Error('Projection pipeline called during a live pipeline');
        const frame: Result[] = [];
        this.frames.push(frame);
        RedisHandlesStore._projectionPipelineDepth++;
        try {
            const result = commands();
            if (result && typeof result.then === 'function') throw new Error('Projection pipeline callback must be synchronous');
        } finally {
            this.frames.pop();
            RedisHandlesStore._projectionPipelineDepth--;
        }
        // Rehydration may perform additional reads; do not append those to a parent frame.
        const frames = this.frames;
        this.frames = [];
        try {
            return frame.map(({ command, args, value }) => command === 'hgetall' ? this.rehydrateObject(args[0], value) : value);
        } finally {
            this.frames = frames;
        }
    }

    protected rehydrateObject(key: string, fields: HashDataType): Record<string, any> | undefined {
        const frames = this.frames;
        this.frames = [];
        try {
            return super.rehydrateObject(key, fields);
        } finally {
            this.frames = frames;
        }
    }

    protected dispatch(command: string, ..._args: any[]): any {
        throw new Error(`Projection transport not implemented for ${command}`);
    }

    public redisClientCall(command: string, ...args: any[]): any {
        if (RedisHandlesStore._pipeline !== undefined) throw new Error('Projection command called during a live pipeline');
        const value = this.dispatch(command, ...args);
        if (command !== 'scard') this.frames.at(-1)?.push({ command, args, value });
        return value;
    }
}
