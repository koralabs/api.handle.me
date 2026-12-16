import '../tests/network-guard.cjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeWorkerError } from './redisSync.worker.js';

// Invariant: failures in Lua commands report an error without forwarding scripts, keys, values, or a stack containing them.
// Removing customCommand redaction exposes the unique secret below in the returned worker error.
test('redacts unexpected custom command failures while retaining other worker errors', () => {
    const secret = 'sensitive-staged-key-and-value';
    const error = new Error(`server failure containing ${secret}`);
    const payload = { cmd: 'customCommand', args: [['EVAL', secret, '1', secret]] };
    const reported = describeWorkerError(payload, error);
    assert.equal(reported.message, 'Valkey customCommand failed');
    assert.equal(reported.stack, undefined);
    assert.doesNotMatch(JSON.stringify(reported), new RegExp(secret));

    const ordinary = describeWorkerError({ cmd: 'get', args: ['ordinary-key'] }, new Error('connection closed'));
    assert.match(ordinary.message, /connection closed/);
    assert.match(ordinary.stack, /connection closed/);
});
