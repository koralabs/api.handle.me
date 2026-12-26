import { bech32 } from 'bech32';
import type { BlockPraos, Transaction, TransactionOutput } from '@cardano-ogmios/schema';
import { bech32FromHex, getSlotNumberFromDate, LockedLambdaReason } from '@koralabs/kora-labs-common';
import request, { SuperTest, Test } from 'supertest';
import App from '../app';
import { HandlesRepository } from '../repositories/handlesRepository';
import OgmiosService from '../services/ogmios/ogmios.service';
import { RedisHandlesStore } from '../stores/redis';

const policy = 'f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a';
const name = 'orbit42';
const asset = '000de1406f726269743432';
const wrongLabel = '000643b06f726269743432'; // Same name, but not its owner token.
const anchor = 'anchor42';
const anchorAsset = '616e63686f723432';
const alice = bech32FromHex(`00${'11'.repeat(28)}${'22'.repeat(28)}`, true);
const bob = bech32FromHex(`00${'33'.repeat(28)}${'44'.repeat(28)}`, true);
const stakeAddress = (byte: string) => bech32.encode('stake_test', bech32.toWords(Buffer.from(`e0${byte.repeat(28)}`, 'hex')));
const aliceStake = stakeAddress('22');
const bobStake = stakeAddress('44');
const mintId = 'a1'.repeat(32);
const transferId = 'b2'.repeat(32);
const lovelace = 2_000_000;

function output(address: string, token: string, datum?: string): TransactionOutput {
    return { address, value: { ada: { lovelace: BigInt(lovelace) }, [policy]: { [token]: 1n } }, datum };
}

function block(slot: number, height: number, transaction: Omit<Transaction, 'spends' | 'signatories'>): BlockPraos {
    return {
        type: 'praos', era: 'babbage', slot, height,
        id: height.toString(16).padStart(64, '0'), ancestor: (height - 1).toString(16).padStart(64, '0'),
        size: { bytes: 0 }, protocol: { version: { major: 8, minor: 0 } },
        issuer: { verificationKey: '', vrfVerificationKey: '', operationalCertificate: { count: 0, kes: { period: 0, verificationKey: '' } }, leaderValue: {} },
        transactions: [{ ...transaction, spends: 'inputs', signatories: [] }]
    };
}

describe('local Preview API consumer journeys', () => {
    const repo = new HandlesRepository(new RedisHandlesStore());
    const ogmios = new OgmiosService(repo);
    let http: SuperTest<Test>;
    let slot: number;

    beforeAll(async () => {
        await repo.initialize();
        const app = await new App({ disableOgmios: true }).initialize();
        http = request(app.getServer());
    });
    beforeEach(() => {
        repo.rollBackToGenesis();
        slot = getSlotNumberFromDate(new Date());
    });
    afterAll(() => repo.destroy());

    // The only test-side writes are the synthetic chain feed and scanner progress. Consumers use HTTP only.
    function observe(height: number, transaction: Parameters<typeof block>[2]) {
        const observed = block(slot + height - 1, height, transaction);
        ogmios.Internal.processBlock(observed);
        repo.setMetrics({ firstSlot: slot - 1000, currentSlot: observed.slot, lastSlot: observed.slot, currentBlockHash: observed.id, tipBlockHash: observed.id });
    }
    function initialObservation() {
        observe(1, {
            id: mintId, inputs: [{ transaction: { id: '00'.repeat(32) }, index: 0 }],
            outputs: [output(alice, anchorAsset), output(alice, asset, '182a')],
            mint: { [policy]: { [asset]: 1n, [anchorAsset]: 1n } }
        });
    }
    const reverse = (address: string) => http.post('/handles/list?type=bech32address').send([address]);

    async function expectResolution(address: string, holder: string, tx: string, index: number, rawDatum: string, decodedDatum: number) {
        const byName = await http.get(`/handles/${name}`).expect(200);
        expect(byName.body).toMatchObject({ name, hex: asset, policy, holder, utxo: `${tx}#${index}`, resolved_addresses: { ada: address } });
        const byHex = await http.get(`/handles/${asset}?hex=true`).expect(200);
        expect(byHex.body).toEqual(byName.body);
        await http.get(`/handles/${name}/utxo`).expect(200, { tx_id: tx, index, lovelace, address, datum: decodedDatum });
        await http.get(`/handles/${asset}/utxo?hex=true`).set('Accept', 'text/plain')
            .expect(200, { tx_id: tx, index, lovelace, address, datum: rawDatum });
        const reverseLookup = await reverse(address).expect(200);
        expect(reverseLookup.body.find((row: { name: string }) => row.name === name)).toEqual(byName.body);
    }

    // Feature: a wallet can resolve the same recipient and output from every public view as ownership changes.
    // Failure: a stale direct address, datum or reverse membership would send a wallet to the old output or recipient.
    // Control: after transfer Alice retains only the unrelated Handle; after burn even Bob's live indexes lose this Handle.
    it('resolves a Handle by name, asset hex, UTxO, payment address and holder across transfer and burn', async () => {
        initialObservation();
        await expectResolution(alice, aliceStake, mintId, 1, '182a', 42);
        const originalHolder = await http.get(`/holders/${aliceStake}`).expect(200);
        expect(originalHolder.body).toMatchObject({ address: aliceStake, total_handles: 2 });
        expect([...originalHolder.body.handles].sort()).toEqual([anchor, name]);

        observe(2, { id: transferId, inputs: [{ transaction: { id: mintId }, index: 1 }], outputs: [output(bob, asset, '182b')] });
        await expectResolution(bob, bobStake, transferId, 0, '182b', 43);
        const oldWallet = await reverse(alice).expect(200).expect('X-Total-Count', '1');
        expect(oldWallet.body.map((row: { name: string }) => row.name)).toEqual([anchor]);
        const oldHolder = await http.get(`/holders/${aliceStake}`).expect(200);
        expect(oldHolder.body).toMatchObject({ address: aliceStake, handles: [anchor], total_handles: 1, default_handle: anchor });
        const newHolder = await http.get(`/holders/${bobStake}`).expect(200);
        expect(newHolder.body).toMatchObject({ address: bobStake, handles: [name], total_handles: 1, default_handle: name });

        observe(3, { id: 'c3'.repeat(32), inputs: [{ transaction: { id: transferId }, index: 0 }], outputs: [], mint: { [policy]: { [asset]: -1n } } });
        for (const path of [`/handles/${name}`, `/handles/${asset}/utxo?hex=true`]) {
            const gone = await http.get(path).expect(404);
            expect(gone.body).toMatchObject({ error: 'handle_not_found' });
        }
        await reverse(bob).expect('X-Total-Count', '0').expect(200, []);
        const goneHolder = await http.get(`/holders/${bobStake}`).expect(404);
        expect(goneHolder.body).toMatchObject({ error: 'holder_not_found' });
        const remaining = await reverse(alice).expect('X-Total-Count', '1').expect(200);
        expect(remaining.body).toEqual(oldWallet.body);
    });

    // Feature: clients never mistake look-alike asset names or unresolved names for a valid recipient.
    // Failure/control: stripping the label without checking stored hex would resolve wrongLabel to the existing Handle.
    it('keeps failed lookups distinct from a successful retry with the exact asset identity', async () => {
        const missing = await http.get(`/handles/${name}`).expect(404);
        expect(missing.body).toMatchObject({ error: 'handle_not_found' });
        initialObservation();
        const wrongAsset = await http.get(`/handles/${wrongLabel}?hex=true`).expect(404);
        const malformed = await http.get('/handles/%2A%2A%2A').expect(404);
        expect(wrongAsset.body).toEqual(missing.body);
        expect(malformed.body).toEqual(missing.body);
        const restricted = await http.get('/handles/shit').expect(451);
        expect(restricted.body).toMatchObject({ error: 'unavailable_for_legal_reasons', message: expect.stringMatching(/protected word/i) });
        const recovered = await http.get(`/handles/${asset}?hex=true`).expect(200);
        expect(recovered.body).toMatchObject({ name, hex: asset, utxo: `${mintId}#1`, resolved_addresses: { ada: alice } });
    });

    // Feature: integrators can distinguish a complete inventory from cold/lagging/updating reads and retry safely.
    // Failure/control: return 200 for cold/lagging reads or downgrade reindex to 202 and a 2xx-only client accepts partial data.
    it('signals cold start, Preview lag and maintenance, then serves the complete inventory again', async () => {
        await reverse(alice).expect('X-Total-Count', '0').expect(202, []);
        initialObservation();
        // Exactly 600 slots behind is outside the Preview tolerance.
        repo.setMetrics({ lastSlot: slot + 600 });
        const lagging = await http.get('/health').expect(202).expect('Cache-Control', 'no-store');
        expect(lagging.body).toMatchObject({ status: 'storage_behind', stats: { current_slot: slot, last_slot: slot + 600 } });
        const provisional = await reverse(alice).expect('X-Total-Count', '2').expect(202);
        expect(provisional.body.map((row: { name: string }) => row.name).sort()).toEqual([anchor, name]);

        repo.setMetrics({ lastSlot: slot + 599, lockLambdas: LockedLambdaReason.ROLLBACK });
        await reverse(alice).expect(202, provisional.body);
        repo.setMetrics({ lockLambdas: LockedLambdaReason.REINDEX });
        await reverse(alice).expect(503);
        const updating = await http.get('/health').expect(202);
        expect(updating.body).toMatchObject({ status: 'updating', stats: { current_slot: slot } });

        repo.setMetrics({ lockLambdas: LockedLambdaReason.UNLOCKED });
        const current = await http.get('/health').expect(200).expect('Cache-Control', 'no-store');
        expect(current.body).toMatchObject({ status: 'current', stats: { current_slot: slot, last_slot: slot + 599 } });
        await reverse(alice).expect('X-Total-Count', '2').expect(200, provisional.body);
    });
});
