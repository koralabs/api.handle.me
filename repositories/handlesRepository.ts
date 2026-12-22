import { Point } from '@cardano-ogmios/schema';
import { AssetNameLabel, asyncForEach, bech32AddressFromHashes, bech32FromHex, buildCharacters, buildDrep, buildHolderInfo, buildNumericModifiers, decodeAddress, decodeCborToJson, EMPTY, getPaymentKeyHash, getRarity, HandlePaginationModel, HandleSearchModel, HandleType, Holder, HolderHandleNames, HolderPaginationModel, HttpException, IApiMetrics, IApiStore, IHandleMetadata, IndexNames, IPersonalization, IPzDatum, IPzDatumConvertedUsingSchema, ISubHandleSettings, ISubHandleTypeSettings, LockedLambdaReason, LogCategory, Logger, MINTED_OG_LIST, MintingData, NETWORK, Sort, StoredHandle, UTxO, UTxOFunctions, UTxOWithTxInfo } from '@koralabs/kora-labs-common';
import { designerSchema, handleDatumSchema, marketplaceDatumSchema, portalSchema, socialsSchema, subHandleSettingsDatumSchema } from '@koralabs/kora-labs-common/utils/cbor';
import * as crypto from 'crypto';
import { isDatumEndpointEnabled } from '../config';
import { MAX_SETS_PER_PIPE } from '../config/constants';
import { BuildPersonalizationInput, HandleOnChainMetadata, MetadataLabel } from '../interfaces/ogmios.interfaces';
import { MarketplaceListingFilters, MarketplaceListingViewModel } from '../models/view/marketplaceListing.view.model';
import { getHandleNameFromAssetName } from '../services/ogmios/utils';
import {
    ensureLabel,
    ensureNoLabel,
    isFoldedRegistryLabel,
    isRegistryLabel
} from '../utils/assetLabelRegistry';
import { canonicalJsonStringify } from '../utils/helpers';
import { CustodyUTxO, datumAssets, isDatumSource, isDatumToken } from '../utils/datumCustody';
import { isHandlePersonalized } from '../utils/isPersonalized';
import { decodeCborFromIPFSFile } from '../utils/ipfs';
const blackListedIpfsCids: string[] = [];
const isTestnet = NETWORK.toLowerCase() !== 'mainnet';
const magicSlotsRange = 50_000; // This is arbitrary and should be adjusted if not enough or too many slots come back from queries.
process.env.INDEX_SCHEMA_VERSION ??= '3'
process.env.UTXO_SCHEMA_VERSION ??= '1'

/** `unverified_datum`: the datum token left verified custody. `rebuild_indexes`: carried over by a rebuild. */
export type HeldHandle = StoredHandle & { unverified_datum?: boolean; rebuild_indexes?: boolean };

/********** RewoundHandle IS USED TO FLAG THE HANDLE TO AVOID SAVING SLOT HISTORY ********************/
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export interface RewoundHandle extends StoredHandle {}
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class RewoundHandle implements RewoundHandle {
    constructor(handle: StoredHandle) {
        Object.assign(this, handle);
    }
}

/********** UpdatedOwnerHandle IS USED TO FLAG THE HANDLE FOR HOLDER LOGIC ***************************/
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export interface UpdatedOwnerHandle extends StoredHandle {}
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class UpdatedOwnerHandle implements UpdatedOwnerHandle {
    constructor(handle: StoredHandle) {
        Object.assign(this, handle);
    }
}

/** What one block changed: every touched record as it was before the block. */
interface BlockUndo {
    handles: { name: string; before?: Record<string, string>; isDefault: boolean }[];
    spent: { id: string; slot: number; before: Record<string, string> }[];
    added: string[];
    mint: { name: string; value: string }[];
}

export class HandlesRepository {
    private store: IApiStore;

    constructor(store: IApiStore) {
        this.store = store;
    }

    // WS1 registry hash methods live on the concrete RedisHandlesStore; surface them off IApiStore
    // the same way this repo already widens the store for other optional store methods. Optional so
    // a bare IApiStore mock degrades gracefully (no registry mirror) instead of throwing.
    private get registryStore() {
        return this.store as IApiStore & {
            setHandleRegistryLabels?: (name: string, labels: string) => void;
            getAllHandleRegistryLabels?: () => Record<string, string>;
        };
    }

    // Rollback bookkeeping lives on the concrete RedisHandlesStore, like the registry hash above.
    private get undoStore() {
        return this.store as IApiStore & {
            setBlockUndo: (blockHash: string, undo: string) => void;
            getBlockUndo: (blockHash: string) => string | undefined;
            removeScannedBlocks: (blockHashes: string[]) => void;
            getRawHash: (index: IndexNames, key: string | number) => Record<string, string> | undefined;
            setRawHash: (index: IndexNames, key: string | number, fields: Record<string, string>) => void;
        };
    }

    // Call before applying a block. `names` are the handles it touches, `outputs` what it creates.
    public recordBlockUndo(blockHash: string, names: string[], outputs: UTxOWithTxInfo[], spentIds: string[]) {
        const handles = [...new Set(names)].map((name) => {
            const before = this.undoStore.getRawHash(IndexNames.HANDLE, name);
            const record = before && (this.store.getHashFromIndex(IndexNames.HANDLE, name) as StoredHandle);
            const isDefault = !!record?.holder && !!this.store.getValuesFromIndexedSet(IndexNames.DEFAULT_HANDLE, record.holder)?.has(name);
            return { name, before, isDefault, reference: record ? record.reference_utxo : undefined };
        });
        // A burn of a held datum token also drops its stored reference output.
        const references = handles.map(({ reference }) => reference).filter((id): id is string => !!id);
        const spent = [...new Set([...spentIds, ...references])].flatMap((id) => {
            const before = this.undoStore.getRawHash(IndexNames.UTXO, id);
            return before ? [{ id, slot: Number(before.slot), before }] : [];
        });
        const stored = new Set(spent.map(({ id }) => id));
        const mint = [...this.buildMintDataFromUTxOs(outputs)].flatMap(([name, entries]) => {
            const known = this.getHandleMintingData(name);
            return entries.map((entry) => canonicalJsonStringify(entry)).filter((value) => !known?.has(value)).map((value) => ({ name, value }));
        });
        const undo: BlockUndo = {
            handles: handles.map(({ name, before, isDefault }) => ({ name, before, isDefault })),
            spent,
            added: outputs.map(({ id }) => id).filter((id) => !stored.has(id) && !this.getUTxO(id)),
            mint
        };
        this.undoStore.setBlockUndo(blockHash, JSON.stringify(undo));
    }

    // Newest block first. False, with nothing changed, unless every block has a record.
    public undoBlocks(blockHashes: string[]): boolean {
        const records = blockHashes.map((hash) => this.undoStore.getBlockUndo(hash));
        if (records.some((record) => !record)) return false;
        records.forEach((record, i) => {
            const undo = JSON.parse(record!) as BlockUndo;
            undo.handles.forEach((handle) => this.restoreHandle(handle));
            undo.added.forEach((id) => {
                this.store.removeValuesFromOrderedSet(IndexNames.UTXO_SLOT, id);
                this.store.removeKeyFromIndex(IndexNames.UTXO, id);
            });
            undo.spent.forEach(({ id, slot, before }) => {
                this.store.addValueToOrderedSet(IndexNames.UTXO_SLOT, slot, id);
                this.undoStore.setRawHash(IndexNames.UTXO, id, before);
            });
            undo.mint.forEach(({ name, value }) => this.store.removeValueFromIndexedSet(IndexNames.MINT, name, value));
            this.undoStore.removeScannedBlocks([blockHashes[i]]);
        });
        return true;
    }

    private restoreHandle({ name, before, isDefault }: BlockUndo['handles'][number]) {
        const current = this.store.getHashFromIndex(IndexNames.HANDLE, name) as StoredHandle | undefined;
        if (!before) {
            if (current) this.removeHandle({ ...current, amount: 1 });
            return;
        }
        this.undoStore.setRawHash(IndexNames.HANDLE, name, before);
        const restored = this.store.getHashFromIndex(IndexNames.HANDLE, name) as StoredHandle;
        if (current && current.holder !== restored.holder) this._removeHandleFromHolder(current.holder, name);
        restored.default = isDefault;
        this.updateHolder(restored);
        this.save(restored, current);
        // save() re-serializes from the typed read; put the exact record back.
        this.undoStore.setRawHash(IndexNames.HANDLE, name, before);
    }

    // Drop one tracked label (001-004) from a surviving handle's registry set (a standalone label
    // burn that keeps the 222/000). No-op if the key was already removed by its 222/000 burn in the
    // same tx. Routed through save() so the derived registry hash + indexes stay consistent.
    public removeHandleLabel(name: string, label: string): void {
        const existing = this.store.getHashFromIndex(IndexNames.HANDLE, name) as StoredHandle | undefined;
        if (!existing) return;
        const current = existing.registry_labels ?? '';
        const updated = ensureNoLabel(current, label);
        if (updated === current) return;
        this.save({ ...existing, registry_labels: updated }, existing);
    }

    public async initialize() {
        await this.store.initialize();
        return this;
    }

    public destroy(): void {
        return this.store.destroy();
    }

    public currentHttpStatus(): number {
        const { lockLambdas } = this.store.getMetrics();
        // REINDEX rebuilds the secondary indexes in place (DEL-then-repopulate). While it
        // runs, enumerations backed by those indexes (holder reverse-list, search, stats)
        // are transiently PARTIAL — a holder's set can momentarily read as a single handle
        // mid-rebuild. 202 is a 2xx that clients treat as OK, so they would consume that
        // half-rebuilt body (the reverse-list "collapse to one handle" symptom). Serve 503
        // instead so clients retry until the rebuild completes and the index is whole again.
        if (lockLambdas === LockedLambdaReason.REINDEX) {
            return 503;
        }
        // ROLLBACK only reverts recent blocks; the index stays complete (just a few slots
        // behind), so stale-but-consistent 202 is correct there.
        if (lockLambdas === LockedLambdaReason.ROLLBACK) {
            return 202;
        }
        return this.isCaughtUp() ? 200 : 202
    }

    public isCaughtUp(): boolean {
        // Slot tolerance only — the previous `currentBlockHash == tipBlockHash` clause
        // flipped status to storage_behind every ~20s as new blocks landed before the
        // scanner caught the new tip, even when we were seconds away from current.
        // Mainnet scans aggressively (5 min budget); testnets scan less often (10 min).
        const { lastSlot = 0, currentSlot = 0 } = this.store.getMetrics();
        // Fail closed when metrics aren't populated yet (cold start before first scan):
        // claiming "caught up" with an uninitialized state would let the lambda serve
        // 200 OK while actually serving stale/empty data.
        if (!lastSlot || !currentSlot) return false;
        const tolerance = isTestnet ? 600 : 300;
        return lastSlot - currentSlot < tolerance;
    }
    
    public getHandle(key: string): StoredHandle | null {
        const handle = structuredClone(this.store.getHashFromIndex(IndexNames.HANDLE, key));
        if (!handle) return null;
        return this.prepareHandle(handle as StoredHandle);
    }

    public getHandleByHex(hex: string): StoredHandle | null {
        const {name} = getHandleNameFromAssetName(hex);
        const handle = this.getHandle(name);
        if(handle?.hex != hex) return null;
        return handle;
    }

    private prepareHandle(handle?: StoredHandle | null) {
        if (!handle) {
            return null;
        }

        // Attach the default Handle
        const handleNames = this.store.getValuesFromIndexedSet(IndexNames.HOLDER, handle.holder) as HolderHandleNames | undefined;
        if (handleNames) {
            const manuallySetDefaultHandle = this.store.getValuesFromIndexedSet(IndexNames.DEFAULT_HANDLE, handle.holder);
            //                                                                                                   Converts numeric handles to a string
            handle.default_in_wallet = manuallySetDefaultHandle?.size ? `${[...manuallySetDefaultHandle][0]}` : `${this.getDefaultHandle(handleNames)?.name ?? handle.name}`;
        }

        // Workaround for numeric handles names
        handle.name = `${handle.name}`
        handle.hex = `${handle.hex}`

        return handle;
    }

    public buildHolder(handles: Set<string>, address: string, defaultHandle?: string, totalHandles?: number, includeHandles = true, manuallySet?: boolean): Holder | undefined {
        if(!handles || handles.size === 0) return;

        const holderTotal = totalHandles ?? handles.size;

        const addressDetails = buildHolderInfo(address);

        const holder: Holder = {
            handles: includeHandles ? [...handles] : [],
            default_handle: defaultHandle || `${this.getDefaultHandle(handles ?? new Set())?.name ?? ''}`,
            manually_set: manuallySet ?? (defaultHandle ? true : false),
            type: addressDetails.type,
            known_owner_name: addressDetails.knownOwnerName?.name ?? '',
            total_handles: holderTotal,
            address: addressDetails.address
        }
        return holder;
    }

    private _shuffle(t: any[])
    { 
        let last = t.length
        let n
        while (last > 0)
        { 
            n = 0 | Math.random() * last;
            const q = t[n]
            const j = --last;
            t[n] = t[j]
            t[j] = q
        }
    }

    public search(pagination?: HandlePaginationModel, searchModel?: HandleSearchModel, namesOnly = false): { searchTotal: number, handles: (StoredHandle | string)[] } {
        const searchFilters = searchModel as (HandleSearchModel & { root_handle?: string }) | undefined;
        const hasSearchFilters = Boolean(
            searchFilters?.characters ||
                searchFilters?.length ||
                searchFilters?.rarity ||
                searchFilters?.numeric_modifiers ||
                searchFilters?.holder_address ||
                searchFilters?.root_handle ||
                searchFilters?.og ||
                searchFilters?.personalized ||
                searchFilters?.handle_type
        );
        const isUnfilteredPaginatedSearch =
            !hasSearchFilters &&
            !searchFilters?.search &&
            !searchFilters?.handles?.length &&
            !pagination?.slotNumber &&
            pagination?.sort !== 'random';

        if (isUnfilteredPaginatedSearch) {
            const metrics = this.store.getMetrics();
            const handleCountFromMetrics = Number(metrics?.handleCount);
            const searchTotal = Number.isFinite(handleCountFromMetrics)
                ? handleCountFromMetrics
                : Number((this.store as any).count?.() ?? 0);

            const startIndex = ((pagination?.page ?? 1) - 1) * (pagination?.handlesPerPage ?? 100);
            const sortOrder = pagination?.sort === 'desc' ? 'desc' : 'asc';
            const pageHandleNames = this.store.getKeysFromIndex(IndexNames.HANDLE, {
                orderBy: sortOrder,
                limit: { offset: startIndex, count: pagination?.handlesPerPage ?? 100 }
            }) as string[];

            if (namesOnly) {
                return { searchTotal, handles: pageHandleNames.map((name) => `${name}`) };
            }

            let handles = (this.store.pipeline(() => {
                for (const h of pageHandleNames) {
                    this.store.getHashFromIndex(IndexNames.HANDLE, h);
                }
            }) as StoredHandle[]);

            const defaultHandlesByHolder = this.resolveDefaultHandlesByHolder(handles);
            handles = handles
                .map((handle) => {
                    if (handle) {
                        handle.name = `${handle.name}`;
                        handle.hex = `${handle.hex}`;
                        handle.default_in_wallet = defaultHandlesByHolder.get(handle.holder) ?? handle.name;
                        return handle;
                    }
                })
                .filter((h): h is StoredHandle => !!h);

            return { searchTotal, handles };
        }

        let handles: StoredHandle[] = [];
        // The ['|empty|'] is important for `AND` searches here and indicates 
        // that we couldn't find any results for one of the search terms
        // When intersected with all other results, ['|empty|'] ensures empty result set
        // while [] means the term wasn't searched so return them all
        const checkEmptyResult = (indexName: IndexNames, term: string | number | undefined) => {
            if (!term) return [];
            const set = this.store.getValuesFromIndexedSet(indexName, term) ?? new Set<string>();
            return set.size === 0 ? [EMPTY] : [...set];
        };

        // get handle name arrays for all the search parameters
        const characterArray = checkEmptyResult(IndexNames.CHARACTER, searchFilters?.characters);
        let lengthArray: string[] = [];
        if (searchFilters?.length?.includes('-')) {
            for (let i = parseInt(searchFilters?.length.split('-')[0]); i <= parseInt(searchFilters?.length.split('-')[1]); i++) {
                lengthArray = lengthArray.concat([...this.store.getValuesFromIndexedSet(IndexNames.LENGTH, i) ?? new Set<string>()]);
            }
            if (lengthArray.length === 0) lengthArray = [EMPTY];
        } else {
            lengthArray = checkEmptyResult(IndexNames.LENGTH, parseInt(searchFilters?.length || '0'));
        }
        const pzArray = searchFilters?.personalized ? checkEmptyResult(IndexNames.PERSONALIZED, 1) : [];
        const typeArray = checkEmptyResult(IndexNames.HANDLE_TYPE, searchFilters?.handle_type);
        const rarityArray = checkEmptyResult(IndexNames.RARITY, searchFilters?.rarity);
        const numericModifiersArray = checkEmptyResult(IndexNames.NUMERIC_MODIFIER, searchFilters?.numeric_modifiers);
        const rootHandleArray = checkEmptyResult(IndexNames.SUBHANDLE, searchFilters?.root_handle);
        const ogArray = searchFilters?.og ? checkEmptyResult(IndexNames.OG, 1) : [];
        const holderArray = (() => {
            if (!searchFilters?.holder_address) return [];
            const holder = this.store.getValuesFromIndexedSet(IndexNames.HOLDER, searchFilters?.holder_address) as HolderHandleNames | undefined;
            return holder?.size ? [...holder] : [EMPTY];
        })();

        let handleNames:string[] | undefined = undefined;
        
        // filter out any empty arrays
        const filtered = [characterArray, lengthArray, typeArray, rarityArray, numericModifiersArray, holderArray, rootHandleArray, ogArray, pzArray].filter((a) => a?.length)
        if (filtered.length == 0) {
            // This means request had no filtered terms, so we need to start with the whole set
            handleNames = Array.from(this.store.getKeysFromIndex(IndexNames.HANDLE)).map((handle) => handle as string);
        }
        else {
            // Get the intersection
            handleNames = [...new Set(filtered.reduce((a, b) => a.filter((c: string) => b.includes(c))))]
                // if there is an EMPTY here, there are no results
                .filter((name) => name !== EMPTY);
        }
        const checkSearch = (name: string, search?: string, handleHex?: string) => {
            if (!search) return true;
            if (name.includes(search)) return true;
            return (handleHex ?? '').includes(search);
        }

        // Check for the searched term or handle list
        handleNames = handleNames.filter((name) => !searchFilters?.handles || searchFilters?.handles.includes(name));
        if (searchFilters?.search) {
            const handlesNeedingHexMatch = handleNames.filter((name) => !name.includes(searchFilters.search!));
            const matchesByHex = new Set<string>();
            const fieldLookupStore = this.store as IApiStore & {
                getHashFieldFromIndex?: (index: IndexNames, key: string | number, field: string) => string | undefined;
            };
            for (let i = 0; i < handlesNeedingHexMatch.length; i += MAX_SETS_PER_PIPE) {
                const handleChunk = handlesNeedingHexMatch.slice(i, i + MAX_SETS_PER_PIPE);
                const handleHexes = (() => {
                    if (fieldLookupStore.getHashFieldFromIndex) {
                        return (this.store.pipeline(() => {
                            for (const handleName of handleChunk) {
                                fieldLookupStore.getHashFieldFromIndex!(IndexNames.HANDLE, handleName, 'hex');
                            }
                        }) as (string | undefined)[]).map((hex, index) => hex ?? Buffer.from(handleChunk[index], 'utf8').toString('hex'));
                    }
                    const searchedHandles = (this.store.pipeline(() => {
                        for (const handleName of handleChunk) {
                            this.store.getHashFromIndex(IndexNames.HANDLE, handleName);
                        }
                    }) as (StoredHandle | undefined)[]);
                    return handleChunk.map((handleName, index) => `${searchedHandles[index]?.hex ?? Buffer.from(handleName, 'utf8').toString('hex')}`);
                })();
                handleChunk.forEach((handleName, index) => {
                    const handleHex = handleHexes[index];
                    if (checkSearch(handleName, searchFilters.search, handleHex)) {
                        matchesByHex.add(handleName);
                    }
                });
            }
            handleNames = handleNames.filter((name) => name.includes(searchFilters.search!) || matchesByHex.has(name));
        }
        const searchTotal = handleNames.length;

        if (pagination?.slotNumber) {
            const {firstSlot, lastSlot, handleCount} = this.store.getMetrics();
            const handleNamesInSlotRage: string[] = [];
            let result: string[] = [];
            let iterations = 0;
            while (handleNamesInSlotRage.length < handleCount! && handleNamesInSlotRage.length < (pagination?.handlesPerPage || 100)) {
                iterations++;
                let options;
                // Get an arbitrary range of slots (slotNumber + magicSlotsRange)
                if (pagination?.sort.toUpperCase() == 'ASC') {
                    const start = pagination?.slotNumber + (magicSlotsRange * (iterations - 1));
                    if (start > (lastSlot ?? firstSlot!)) {
                        break;
                    }
                    options = {
                        start, 
                        end: pagination?.slotNumber + (magicSlotsRange * iterations),
                        orderBy: 'ASC' as Sort
                    }
                }
                else {
                    const start = pagination?.slotNumber - (magicSlotsRange * (iterations - 1));
                    if (start < firstSlot!) {
                        break;
                    }
                    options = {
                        start, 
                        end: pagination?.slotNumber - (magicSlotsRange * iterations) ,
                        orderBy: 'DESC' as Sort
                    }
                }
                result = this.store.getValuesFromOrderedSet(IndexNames.SLOT, 0, options) as string[]
                handleNamesInSlotRage.push(...result.filter(h => handleNames?.includes(h as string)) as string[]);
            }
            handleNames = handleNamesInSlotRage;
        }
        else {
            switch (pagination?.sort) {
                case 'random':
                    this._shuffle(handleNames);
                    break;
                case 'desc': 
                    handleNames.sort((h1, h2) => h2.localeCompare(h1));
                    break;
                default:
                    handleNames.sort((h1, h2) => h1.localeCompare(h2));
                    break;
            }
        }
    
        const startIndex = ((pagination?.page ?? 1) - 1) * (pagination?.handlesPerPage ?? 100);
        handleNames = handleNames.slice(startIndex, startIndex + (pagination?.handlesPerPage ?? 100));
        if (namesOnly) {
            return { searchTotal, handles: (handleNames ?? []).map((name) => `${name}`) };
        }

        handles = (this.store.pipeline(() => {
            for (const h of handleNames) {
                this.store.getHashFromIndex(IndexNames.HANDLE, h)
            }
        }) as StoredHandle[])
        const defaultHandlesByHolder = this.resolveDefaultHandlesByHolder(handles);

        handles = handles.map((handle,i) => {
            if (handle) {
                handle.name = `${handle.name}`
                handle.hex = `${handle.hex}`
                handle.default_in_wallet = defaultHandlesByHolder.get(handle.holder) ?? handle.name;
                return handle;
            }
        }).filter(h => !!h)
    

        return { searchTotal, handles };
    }

    private resolveDefaultHandlesByHolder(handles: StoredHandle[]): Map<string, string> {
        const defaultsByHolder = new Map<string, string>();
        const holderAddresses = [...new Set(handles.map((handle) => handle?.holder).filter((holder): holder is string => !!holder))];
        if (!holderAddresses.length) return defaultsByHolder;

        const explicitDefaultSets = (this.store.pipeline(() => {
            for (const holderAddress of holderAddresses) {
                this.store.getValuesFromIndexedSet(IndexNames.DEFAULT_HANDLE, holderAddress);
            }
        }) as (Set<string> | undefined)[]);

        const holdersMissingDefault: string[] = [];
        holderAddresses.forEach((holderAddress, index) => {
            const defaultSet = explicitDefaultSets[index];
            if (defaultSet?.size) {
                defaultsByHolder.set(holderAddress, `${[...defaultSet][0]}`);
                return;
            }
            holdersMissingDefault.push(holderAddress);
        });

        if (!holdersMissingDefault.length) return defaultsByHolder;

        const holderHandleSets = (this.store.pipeline(() => {
            for (const holderAddress of holdersMissingDefault) {
                this.store.getValuesFromIndexedSet(IndexNames.HOLDER, holderAddress) as HolderHandleNames;
            }
        }) as HolderHandleNames[]);

        holdersMissingDefault.forEach((holderAddress, index) => {
            const holderHandles = holderHandleSets[index] ?? new Set<string>();
            if (holderHandles.size === 1) {
                defaultsByHolder.set(holderAddress, `${[...holderHandles][0]}`);
                return;
            }
            if (holderHandles.size > 1000) {
                defaultsByHolder.set(holderAddress, `${[...holderHandles][0] ?? ''}`);
                return;
            }

            const fallbackDefault = this.getDefaultHandle(holderHandles)?.name;
            if (fallbackDefault) defaultsByHolder.set(holderAddress, `${fallbackDefault}`);
        });

        return defaultsByHolder;
    }

    public addUTxO(utxo: UTxOWithTxInfo) {
        // save the UTxO id to the store with slot as the key
        this.store.addValueToOrderedSet(IndexNames.UTXO_SLOT, utxo.slot, utxo.id);

        // save the UTxO to the store
        this.store.setHashOnIndex(IndexNames.UTXO, utxo.id, utxo);
    }

    public getHandleMintingData = (handle: string) => {
        return this.store.getValuesFromIndexedSet(IndexNames.MINT, handle) as Set<string>;
    }

    private getMintedAssetNames(utxo: UTxOWithTxInfo): string[] {
        const mintedAssetNames = new Set<string>();
        for (const [, rawMintAssets] of utxo.mint) {
            const mintAssets = rawMintAssets as unknown;
            if (Array.isArray(mintAssets)) {
                mintAssets.forEach((assetName) => mintedAssetNames.add(assetName));
                continue;
            }

            if (!mintAssets || typeof mintAssets !== 'object') continue;

            Object.entries(mintAssets as Record<string, bigint>).forEach(([assetName, quantity]) => {
                if (quantity > 0n) mintedAssetNames.add(assetName);
            });
        }
        return Array.from(mintedAssetNames);
    }

    public buildMintingDataFromUTxO(utxo: UTxOWithTxInfo) {
        const mintingData: Map<string, MintingData[]>  = new Map();
        const mintedAssetNames = this.getMintedAssetNames(utxo);
        for (const asset of utxo.handles) {
            for (const assetName of asset[1]) {
                // Don't process the nameless token.
                if (assetName === '') continue;
                const { isCip67, name, assetLabel } = getHandleNameFromAssetName(assetName);

                const justMinted = isCip67 
                    ? (assetLabel === AssetNameLabel.LBL_222 || assetLabel === AssetNameLabel.LBL_000)
                        ? mintedAssetNames.includes(assetName) 
                        : false 
                    : mintedAssetNames.includes(assetName);

                if (justMinted) {
                    // TODO: Change metadata to only include handle metadata
                    const data = { created_slot: utxo.slot, metadata: utxo.metadata, txHash: `${utxo.tx_id}` };
                    const existingMintData = mintingData.get(name);
                    if (existingMintData) existingMintData.push(data)
                    else mintingData.set(name, [data]);
                }
            }
        }

        const missingMintingDataHandles = utxo.handles.flatMap(([, handles]) => handles).map(h => getHandleNameFromAssetName(h).name).filter(handleName => {
            return !mintingData.get(handleName)
        })

        const retrievedMintingData = this.store.pipeline(() => {
            missingMintingDataHandles.forEach(name => {
                this.getHandleMintingData(name);
            })
        }) as Set<string>[];

        retrievedMintingData.forEach((md, i) => {
            const handleName = missingMintingDataHandles[i];
            mintingData.set(handleName, Array.from(md ?? []).map(md => JSON.parse(md)));
        })

        return mintingData
    }

    public buildIndexInfoFromUTxO(utxo: UTxOWithTxInfo, mintData?: Map<string, MintingData[]>) {
        const mintingData = mintData ?? this.buildMintingDataFromUTxO(utxo);
        
        // we need holders from the handles that are in the utxo
        const holders = new Map<string, HolderHandleNames>();
        const handles = new Map<string, StoredHandle>();

        const keys: string[] = [];
        const results = this.store.pipeline(() => {
            for (const asset of utxo.handles) {
                for (const assetName of asset[1]) {
                    if (assetName === '') continue;
                    const { name } = getHandleNameFromAssetName(assetName);

                    const info = buildHolderInfo(utxo.address);
                    this.store.getValuesFromIndexedSet(IndexNames.HOLDER, info.address) as HolderHandleNames

                    this.store.getHashFromIndex(IndexNames.HANDLE, name);

                    keys.push(info.address, name);
                }
            }
        }) as (HolderHandleNames | StoredHandle)[];

        for (let i = 0; i < keys.length; i = i + 2) {
            const handleNames = results[i] as HolderHandleNames;
            const storedHandle = results[i + 1] as StoredHandle;
            holders.set(keys[i] as string, handleNames);
            handles.set(keys[i + 1] as string, storedHandle);
        }

        const existingHolderAddresses = [...new Set([...handles.values()].map((handle) => handle?.holder).filter((holderAddress): holderAddress is string => !!holderAddress && !holders.has(holderAddress)))];
        if (existingHolderAddresses.length > 0) {
            const existingHolderSets = this.store.pipeline(() => {
                for (const holderAddress of existingHolderAddresses) this.store.getValuesFromIndexedSet(IndexNames.HOLDER, holderAddress);
            }) as HolderHandleNames[];
            existingHolderAddresses.forEach((holderAddress, index) => {
                holders.set(holderAddress, existingHolderSets[index] ?? new Set<string>());
            });
        }

        return {
            mintingData,
            holders,
            handles
        }
    }

    private addUTxOWithMintingData(utxo: UTxOWithTxInfo, mintingData?: Map<string, MintingData[]>) {
        const { mintingData: resolvedMintingData, holders, handles } = this.buildIndexInfoFromUTxO(utxo, mintingData);

        this.store.pipeline(() => {
            this.addUTxO(utxo);
            this.updateHandleIndexes(utxo, resolvedMintingData, handles, holders);
        });
    }

    public getUTxOs(slot: number): UTxOWithTxInfo[] {
        const utxoIds = this.store.getValuesFromOrderedSet(IndexNames.UTXO_SLOT, slot)
        if (!utxoIds) return [];

        return [...utxoIds as string[]].map(id => this.store.getHashFromIndex(IndexNames.UTXO, id) as UTxOWithTxInfo);
    }

    // The last verified holding of a held datum token stays stored, so a rebuild or snapshot can replay it.
    private getHeldUTxOs(ids: string[]): Set<string> {
        if (!ids.length) return new Set();
        const records = (this.store.pipeline(() => {
            ids.forEach((id) => this.getUTxO(id));
        }) as (CustodyUTxO | undefined)[]);
        const candidates = records.flatMap((record, i) => (record ? datumAssets(record).map(({ name }) => ({ id: ids[i], name: getHandleNameFromAssetName(name).name })) : []));
        if (!candidates.length) return new Set();
        const handles = this.store.pipeline(() => {
            candidates.forEach(({ name }) => this.store.getHashFromIndex(IndexNames.HANDLE, name));
        }) as (HeldHandle | undefined)[];
        return new Set(candidates.filter(({ id }, i) => handles[i]?.unverified_datum && handles[i]?.reference_utxo === id).map(({ id }) => id));
    }

    public removeUTxOs(utxos: string[]) {
        const held = this.getHeldUTxOs(utxos);
        this.store.pipeline(() => {
            for (const utxo of utxos.filter((id) => !held.has(id))) {
                this.store.removeValuesFromOrderedSet(IndexNames.UTXO_SLOT, utxo);
                this.store.removeKeyFromIndex(IndexNames.UTXO, utxo);
            }
        });
    }

    public addMintData(mintData: Map<string, MintingData[]>) {    
        this.store.pipeline(() => {
            for (const [handleName, mintingData] of mintData) {
                mintingData.forEach(md => {
                    this.store.addValueToIndexedSet(IndexNames.MINT, handleName, canonicalJsonStringify(md));
                }) 
            }
        });
    }

    private buildMintDataFromUTxOs(utxos: UTxOWithTxInfo[]): Map<string, MintingData[]> {
        const mintData = new Map<string, MintingData[]>();
        for (const utxo of utxos) {
            for (const assetName of this.getMintedAssetNames(utxo)) {
                if (assetName === '') continue;
                const { isCip67, name, assetLabel } = getHandleNameFromAssetName(assetName);
                const shouldIndexMint = isCip67
                    ? assetLabel === AssetNameLabel.LBL_222 || assetLabel === AssetNameLabel.LBL_000
                    : true;

                if (!shouldIndexMint) continue;
                const data: MintingData = { created_slot: utxo.slot, metadata: utxo.metadata, txHash: `${utxo.tx_id}` };
                const existing = mintData.get(name);
                if (existing) existing.push(data);
                else mintData.set(name, [data]);
            }
        }

        return mintData;
    }

    public addMintDataFromUTxOs(utxos: UTxOWithTxInfo[]): Map<string, MintingData[]> {
        const mintData = this.buildMintDataFromUTxOs(utxos);
        this.addMintData(mintData);
        return mintData;
    }

    public addUTxOsWithMintDataAndUpdateIndexes(utxos: UTxOWithTxInfo[], mintingData?: Map<string, MintingData[]>) {
        const resolvedMintingData = mintingData ?? this.addMintDataFromUTxOs(utxos);
        for (const utxo of utxos) {
            const utxoMintingData = this.getMintedAssetNames(utxo).length ? resolvedMintingData : undefined;
            this.addUTxOWithMintingData(utxo, utxoMintingData);
        }
    }

    public addUTxOsWithMintData(utxos: UTxOWithTxInfo[], mintingData?: Map<string, MintingData[]>) {
        if (!mintingData) this.addMintDataFromUTxOs(utxos);
        for (const utxo of utxos) {
            this.store.pipeline(() => {
                this.addUTxO(utxo);
            });
        }
    }

    public getMarketplaceListings(validatorHashes: string[], filters: MarketplaceListingFilters = {}): MarketplaceListingViewModel[] {
        const validators = new Set(validatorHashes);
        const names = [...new Set(this.getHandlesByPaymentKeyHashes([...validators]))].filter((name) => name !== EMPTY).sort();
        const listings: MarketplaceListingViewModel[] = [];
        for (const name of names) {
            const handle = this.store.getHashFromIndex(IndexNames.HANDLE, name) as StoredHandle | undefined;
            if (!handle?.utxo || (filters.search && !String(handle.name).toLowerCase().includes(filters.search))) continue;
            const utxo = this.getUTxO(handle.utxo);
            if (!utxo?.datum) continue;
            // Store failures remain request failures; only malformed listing data is skipped.
            const listing = this.buildMarketplaceListing(handle, utxo, validators, filters.holderAddress);
            if (!listing) continue;
            listings.push(listing);
        }
        return listings;
    }

    private buildMarketplaceListing(handle: StoredHandle, utxo: UTxOWithTxInfo, validators: Set<string>, holderFilter?: string): MarketplaceListingViewModel | null {
        try {
            const addressHex = decodeAddress(utxo.address);
            if (!addressHex || !['1', '3', '7'].includes(addressHex[0]) || !validators.has(addressHex.slice(2, 58))) return null;
            if (addressHex[1] !== (isTestnet ? '0' : '1') || ![58, 114].includes(addressHex.length)) return null;
            if (!utxo.handles.some(([policy, assets]) => policy === handle.policy && assets.includes(handle.hex))) return null;
            const asset = getHandleNameFromAssetName(handle.hex);
            if (asset.isCip67 && asset.assetLabel !== AssetNameLabel.LBL_222) return null;
            if (asset.name !== String(handle.name)) return null;
            if (!Number.isSafeInteger(utxo.slot) || utxo.slot < 0) return null;

            const decoded = decodeCborToJson({ cborString: utxo.datum!, schema: marketplaceDatumSchema });
            if (!decoded || Object.keys(decoded).length !== 1) return null;
            const fields = decoded.constructor_0;
            if (!Array.isArray(fields) || fields.length !== 2) return null;
            const [payouts, owner] = fields;
            if (!Array.isArray(payouts) || !payouts.length || typeof owner !== 'string' || !/^0x[0-9a-f]{56}$/i.test(owner)) return null;

            let price = 0;
            let payoutAddress = '';
            for (const payout of payouts) {
                if (!payout || Object.keys(payout).length !== 1 || !Array.isArray(payout.constructor_0) || payout.constructor_0.length !== 2) return null;
                const [encodedAddress, lovelace] = payout.constructor_0;
                if (typeof encodedAddress !== 'string' || !/^0x[0-9a-f]+$/i.test(encodedAddress)) return null;
                const hex = encodedAddress.slice(2);
                const type = Number.parseInt(hex[0], 16);
                if (!((type <= 3 && hex.length === 114) || ([6, 7].includes(type) && hex.length === 58))) return null;
                if (!Number.isSafeInteger(lovelace) || lovelace < 0) return null;
                price += lovelace;
                if (!Number.isSafeInteger(price)) return null;
                // Plutus Address data has no network ID. Apply the listing UTxO's network.
                const address = bech32FromHex(`${hex[0]}${addressHex[1]}${hex.slice(2)}`, isTestnet);
                payoutAddress ||= address;
            }
            const ownerAddress = bech32AddressFromHashes(owner.slice(2), 'key', '', 'key', 'addr', isTestnet);
            const holder = addressHex.length === 114 ? buildHolderInfo(utxo.address).address : ownerAddress;
            if (holderFilter && holder !== holderFilter && ownerAddress !== holderFilter) return null;
            return {
                assetName: String(handle.name),
                assetNameHex: handle.hex,
                assetLabel: asset.assetLabel ?? '',
                policyId: handle.policy,
                utxo: new UTxO(utxo),
                holder,
                payoutAddress,
                price,
                slotNumber: utxo.slot,
                ...(handle.image && { image: handle.image })
            };
        } catch {
            return null;
        }
    }

    public getMetrics(): IApiMetrics {  
        return this.store.getMetrics();
    }

    public getHandlesByHolderAddresses = (addresses: string[]): string[]  => {
        return addresses.map((address) => {
            const array = Array.from((this.store.getValuesFromIndexedSet(IndexNames.HOLDER, address) as HolderHandleNames) ?? new Set());
            return array.length === 0 ? [EMPTY] : array;
        }
        ).concat(addresses.map((address) => { // convert holder addresses to hash and look in that index too
            const decodedAddress = decodeAddress(address);
            if (!decodedAddress) return [EMPTY];
            const hashed = crypto.createHash('md5').update(decodedAddress, 'hex').digest('hex');
            const array: string[] = Array.from(this.store.getValuesFromIndexedSet(IndexNames.HASH_OF_STAKE_KEY_HASH, hashed!) ?? new Set());
            return array.length === 0 ? [EMPTY] : array;
        })).flat() as string[];
    }

    public getAllHolders(params: { pagination: HolderPaginationModel; includeHandles?: boolean; }): Holder[] {
        const pagination = params.pagination;
        const includeHandles = params.includeHandles ?? true;
        const startRecord = (pagination.page - 1) * pagination.recordsPerPage;
        const holderAddresses = (this.store.getValuesFromOrderedSet(
            IndexNames.HOLDER_COUNT,
            0,
            { orderBy: pagination.sort, limit: { offset: startRecord, count: pagination.recordsPerPage } }
        ) ?? []).map((holderAddress) => `${holderAddress}`);
        const holders: Holder[] = [];
        if (!holderAddresses.length) return holders;

        const defaultHandles: (Set<string> | undefined)[] = (this.store.pipeline(() => {
            for (const h of holderAddresses) {
                this.store.getValuesFromIndexedSet(IndexNames.DEFAULT_HANDLE, h);
            }
        }) as (Set<string> | undefined)[]);

        const holderCountsFromScores = includeHandles
            ? undefined
            : (this.store as IApiStore & { getScoresFromOrderedSet?: (index: IndexNames, values: string[]) => number[] })
                .getScoresFromOrderedSet?.(IndexNames.HOLDER_COUNT, holderAddresses);

        const holderHandleNames: HolderHandleNames[] = (this.store.pipeline(() => {
            for (const h of holderAddresses) {
                this.store.getValuesFromIndexedSet(
                    IndexNames.HOLDER,
                    h,
                    includeHandles ? undefined : { orderBy: 'asc', limit: { offset: 0, count: 1 } }
                ) as HolderHandleNames;
            }
        }) as HolderHandleNames[]);

        const holderCounts = holderAddresses.map((holderAddress, index) => {
            if (includeHandles) return holderHandleNames[index]?.size ?? 0;
            const score = Number(holderCountsFromScores?.[index]);
            if (Number.isFinite(score)) return score;
            return (this.store.getValuesFromIndexedSet(IndexNames.HOLDER, holderAddress) as HolderHandleNames)?.size ?? holderHandleNames[index]?.size ?? 0;
        });

        const holderAddressesMissingComputedDefault = includeHandles
            ? []
            : holderAddresses.filter((holderAddress, index) => {
                if (defaultHandles[index]?.size) return false;
                const holderCount = holderCounts[index] ?? 0;
                return holderCount > 1 && holderCount <= 1000;
            });

        const fullHolderSetsForDefault = new Map<string, HolderHandleNames>();
        if (holderAddressesMissingComputedDefault.length) {
            const fullSets = (this.store.pipeline(() => {
                for (const holderAddress of holderAddressesMissingComputedDefault) {
                    this.store.getValuesFromIndexedSet(IndexNames.HOLDER, holderAddress) as HolderHandleNames;
                }
            }) as HolderHandleNames[]);

            holderAddressesMissingComputedDefault.forEach((holderAddress, index) => {
                fullHolderSetsForDefault.set(holderAddress, fullSets[index] ?? new Set<string>());
            });
        }

        const firstHandleNames = holderHandleNames.map((names) => `${[...(names ?? new Set<string>())][0] ?? ''}`);
        const storedHandles = this.store.pipeline(() => {
            for (const firstHandleName of firstHandleNames) {
                if (firstHandleName) this.store.getHashFromIndex(IndexNames.HANDLE, firstHandleName) as StoredHandle;
            }
        }) as StoredHandle[]

        let storedHandleIndex = 0;
        holderAddresses.forEach((holderAddress, index) => {
            const firstHandleName = firstHandleNames[index];
            const holderHandleNamesSet = holderHandleNames[index] ?? new Set<string>();
            const storedHandle = firstHandleName ? storedHandles[storedHandleIndex++] : undefined;
            if (!storedHandle?.resolved_addresses?.ada) return;

            const manuallySetDefault = [...(defaultHandles[index] ?? [])]?.[0];
            const resolvedDefault = manuallySetDefault
                || (() => {
                    const holderCount = holderCounts[index] ?? holderHandleNamesSet.size;
                    if (holderCount <= 1 || holderCount > 1000) return `${firstHandleName}`;
                    const handlesForDefault = includeHandles
                        ? holderHandleNamesSet
                        : (fullHolderSetsForDefault.get(holderAddress) ?? holderHandleNamesSet);
                    return `${this.getDefaultHandle(handlesForDefault)?.name ?? firstHandleName}`;
                })();

            const holder = this.buildHolder(
                includeHandles ? holderHandleNamesSet : new Set(firstHandleName ? [firstHandleName] : []),
                storedHandle.resolved_addresses.ada,
                resolvedDefault,
                holderCounts[index] ?? holderHandleNamesSet.size,
                includeHandles,
                Boolean(manuallySetDefault)
            );
            if (holder) holders.push(holder);
        });

        return holders;
    }

    public getHolder(address: string): Holder | undefined {
        const handleNames = this.store.getValuesFromIndexedSet(IndexNames.HOLDER, address) as HolderHandleNames;
        const defaultHandle = this.store.getValuesFromIndexedSet(IndexNames.DEFAULT_HANDLE, address);
        const storedHandle = this.store.getHashFromIndex(IndexNames.HANDLE, [...handleNames][0]) as StoredHandle;
        if (!storedHandle?.resolved_addresses?.ada) return undefined;
        return this.buildHolder(handleNames, storedHandle.resolved_addresses.ada, [...(defaultHandle ?? [])]?.[0])
    }

    public getHandlesByStakeKeyHashes = (hashes: string[]): string[]  => {
        return hashes.map((h) => {
            if (!/^[0-9a-fA-F]*$/.test(h) || h.length % 2 !== 0) {
                return [EMPTY];
            }
            const hashed = crypto.createHash('md5').update(h, 'hex').digest('hex');
            const array = Array.from(this.store.getValuesFromIndexedSet(IndexNames.HASH_OF_STAKE_KEY_HASH, hashed!) ?? []);
            return array.length === 0 ? [EMPTY] : array;
        }).flat() as string[];
    }

    public getHandlesByPaymentKeyHashes = (hashes: string[]): string[]  => {
        return hashes.map((h) => {
            const array = Array.from(this.store.getValuesFromIndexedSet(IndexNames.PAYMENT_KEY_HASH, h) ?? []);
            return array.length === 0 ? [EMPTY] : array;
        }
        ).flat() as string[];
    }

    public getHandlesByAddresses = (addresses: string[]): string[] => {
        return addresses.map((h) => {
            const array = Array.from(this.store.getValuesFromIndexedSet(IndexNames.ADDRESS, h) ?? []);
            return array.length === 0 ? [EMPTY] : array;
        }
        ).flat() as string[];
    }

    public getHandlesByAddressesAsync = async (addresses: string[]): Promise<string[]> => {
        const results = await asyncForEach(addresses, async (h) => {
            const array = Array.from(this.store.getValuesFromIndexedSet(IndexNames.ADDRESS, h) ?? []);
            return array.length === 0 ? [EMPTY] : array;
        }, 250);
        return results.flat();
    }

    public getHandleDatumByName(handleName: string): string | null {
        const handle = this.getHandle(handleName);
        if (!handle || !handle.utxo) {
            throw new HttpException(404, 'Not found');
        }

        const { has_datum, datum = null } = handle;
        if (!has_datum) return null;
        return datum;
    }

    public getSubHandlesByRootHandle(handleName: string): StoredHandle[] {
        const subHandles = this.store.getValuesFromIndexedSet(IndexNames.SUBHANDLE, handleName) ?? new Set<string>();
        return [...subHandles].reduce<StoredHandle[]>((agg, item) => {
            const subHandle = this.getHandle(item);
            if (subHandle) {
                agg.push(subHandle);
            }
            return agg;
        }, []);
    }

    public getRootHandleNames(): string[] {
        // We expect at least one SubHandle to be minted to be counted as a rootHandle (have an entry in SUBHANDLE index)
        return this.store.getKeysFromIndex(IndexNames.SUBHANDLE) as string[];
    }

    public setMetrics(metrics: Partial<IApiMetrics>): void {
        this.store.setMetrics(metrics);
    }

    public rollBackToGenesis(): void {
        this.store.rollBackToGenesis();
    }

    public removeHandle(handle: StoredHandle | RewoundHandle): void {
        const handleName = handle.name;
        const amount = handle.amount - 1;

        if (amount <= 0) {
            const held = handle as HeldHandle;
            if (held.unverified_datum && held.reference_utxo) {
                this.store.removeValuesFromOrderedSet(IndexNames.UTXO_SLOT, held.reference_utxo);
                this.store.removeKeyFromIndex(IndexNames.UTXO, held.reference_utxo);
            }
            // if (handle.name == 'ap@adaprotocol')
            //     debugLog('ap@adaprotocol being burned', slotNumber, handle);
            this.store.removeKeyFromIndex(IndexNames.HANDLE, handle.name);

            // WS1 registry: the 222/000 is gone, so the key leaves the MPT — drop its registry value.
            this.registryStore.setHandleRegistryLabels?.(handleName, '');

            // set all one-to-many indexes
            this.store.removeValueFromIndexedSet(IndexNames.RARITY, handle.rarity, handleName)
            this.store.removeValueFromIndexedSet(IndexNames.OG, Number(handle.og_number), handleName);
            this.store.removeValueFromIndexedSet(IndexNames.CHARACTER, handle.characters, handleName)
            const payment_key_hash = getPaymentKeyHash(handle.resolved_addresses.ada)!;
            this.store.removeValueFromIndexedSet(IndexNames.PAYMENT_KEY_HASH, payment_key_hash, handleName)
            this.store.removeValueFromIndexedSet(IndexNames.ADDRESS, handle.resolved_addresses.ada, handleName)
            this.store.removeValueFromIndexedSet(IndexNames.NUMERIC_MODIFIER, handle.numeric_modifiers, handleName)
            this.store.removeValueFromIndexedSet(IndexNames.LENGTH, handle.length, handleName)

            // save() writes to HANDLE_TYPE, PERSONALIZED, and SLOT — burn must clean them too,
            // or searches filtered by those indexes will return keys that no longer exist in HANDLE.
            this.store.removeValueFromIndexedSet(IndexNames.HANDLE_TYPE, handle.handle_type, handleName);
            // Remove from both PERSONALIZED buckets instead of recomputing the current value.
            // Recomputation (image_hash vs standard_image_hash + personalization fields) can
            // disagree with what save() wrote if the on-handle state has drifted from legacy
            // imports or partial updates, leaving an orphan in the opposite bucket. SREM on the
            // wrong bucket is a no-op, so this is defensive without side effects.
            this.store.removeValueFromIndexedSet(IndexNames.PERSONALIZED, 0, handleName);
            this.store.removeValueFromIndexedSet(IndexNames.PERSONALIZED, 1, handleName);
            this.store.removeValuesFromOrderedSet(IndexNames.SLOT, handleName);

            // delete from subhandles index
            if (handleName.includes('@')) {
                const rootHandle = handleName.split('@')[1];
                this.store.removeValueFromIndexedSet(IndexNames.SUBHANDLE, rootHandle, handleName);
            }

            // remove the handle from the holder
            this._removeHandleFromHolder(handle.holder, handleName);

            // if (handle.name == 'ap@adaprotocol')
            //     debugLog('ap@adaprotocol burned', slotNumber, this.store.getHandle(handle.name));
        } else {
            const updatedHandle = { ...handle, amount };
            this.save(updatedHandle, handle);
        }
    }

    public updateHolder(handle: StoredHandle, holders?: Map<string, HolderHandleNames>) {
        const resolvedAddress = handle.resolved_addresses?.ada;
        if (resolvedAddress) {
            const holderInfo = buildHolderInfo(resolvedAddress);
            handle.holder = holderInfo.address;
            handle.holder_type = holderInfo.type;
        }

        let holderHandles: Set<string> = new Set<string>();

        if(holders) {
            holderHandles = holders?.get(handle.holder) ?? new Set<string>();
        } else {
            holderHandles = this.store.getValuesFromIndexedSet(IndexNames.HOLDER, handle.holder) as HolderHandleNames;
        }

        if (handle.default) {
            this.store.addValueToIndexedSet(IndexNames.DEFAULT_HANDLE, handle.holder, handle.name);
        } else {
            this.store.removeValueFromIndexedSet(IndexNames.DEFAULT_HANDLE, handle.holder, handle.name);
        }

        delete handle.default; // This is a temp property not meant to save to the handle

        // Reflect the SADD below in the local set BEFORE deriving the HOLDER_COUNT score.
        // Doing it in a standalone statement (not inside `holders?.set(...)`) matters: when
        // `holders` is undefined (live path) the optional-chained call short-circuits and
        // never evaluates its argument, so the previous `holderHandles.add(...)` there was
        // skipped and the count was written one short for a fresh add. holderHandles is the
        // holder's live set (live path) or the caller map's set (bulk); either way it must
        // count handle.name so HOLDER_COUNT isn't under-reported.
        holderHandles.add(handle.name);
        holders?.set(handle.holder, holderHandles);

        this.store.addValueToIndexedSet(IndexNames.HOLDER, handle.holder, handle.name);
        this.store.addValueToOrderedSet(IndexNames.HOLDER_COUNT, holderHandles.size, handle.holder);
    }

    public updateHandleIndexes(utxo: UTxOWithTxInfo, mintingData?: Map<string, MintingData[]>, handles?: Map<string, StoredHandle>, holders?: Map<string, HolderHandleNames>, options?: { suppressDoubleMintDetection?: boolean }): void {
        const mintedAssetNames = this.getMintedAssetNames(utxo);
        for (const asset of utxo.handles) {
            const policy = asset[0];
            for (const assetName of asset[1]) {
                if (assetName === '') {
                    // Don't process the nameless token.
                    continue;
                }

                const assetDetails = getHandleNameFromAssetName(assetName);
                const { ownerTokenHex, name, isCip67 } = assetDetails;

                //const mintIndexValue = this.store.getValuesFromIndexedSet(IndexNames.MINT, name) as Set<string>;
                //.map<MintingData>(md => JSON.parse(md))
                const mintIndexValue = mintingData?.get(name) 
                                            ?? Array.from(this.store.getValuesFromIndexedSet(IndexNames.MINT, name) 
                                            ?? new Set<string>())
                                        .map<MintingData>(md => JSON.parse(md));
                const firstMintingData = Array.from(mintIndexValue).sort((a, b) => a.created_slot - b.created_slot)[0]

                // mintingData from the index should never be undefined.
                // however, metadata can.
                const existingHandle = handles?.get(name) ?? (this.store.getHashFromIndex(IndexNames.HANDLE, name) as StoredHandle) ?? undefined;

                if (!firstMintingData) {
                    const indexedMintingData = this.store.getValuesFromIndexedSet(IndexNames.MINT, name) ?? new Set<string>();
                    const utxoHandleNames = utxo.handles.flatMap(([, names]) => names);
                    const mintingMapKeys = mintingData ? Array.from(mintingData.keys()) : [];
                    const mintingContext = {
                        handleName: name,
                        utxoId: utxo.id,
                        txId: utxo.tx_id,
                        slot: utxo.slot,
                        blockHash: utxo.blockHash,
                        mintedAssetNames,
                        utxoHandleNames,
                        indexedMintCount: indexedMintingData.size,
                        mintingMapKeysCount: mintingMapKeys.length,
                        mintingMapKeysPreview: mintingMapKeys.slice(0, 10)
                    };
                    throw new Error(`No minting data found for ${name} while processing ${utxo.id} | mintingContext=${JSON.stringify(mintingContext)}`);
                }

                const metadata: { [handleName: string]: HandleOnChainMetadata } | undefined = (firstMintingData.metadata?.[MetadataLabel.NFT] as any)?.[policy];
                const data = metadata && (metadata[isCip67 ? ownerTokenHex : name] as unknown as IHandleMetadata);

                const { address, slot } = utxo
                let handle = structuredClone(existingHandle)
                    ?? this._buildHandle({name, hex: ownerTokenHex, policy, resolved_addresses: {ada: address}, updated_slot_number: slot, created_slot_number: firstMintingData.created_slot}, data);
                
                // if (['ap@adaprotocol', 'b-263-54'].some(n => n == handle.name))
                //     debugLog('PROCESSED SCANNED INFO START', slotNumber, {...handle, utxo})

                const isMintTx = assetDetails.isCip67 
                    ? (assetDetails.assetLabel === AssetNameLabel.LBL_222 || assetDetails.assetLabel === AssetNameLabel.LBL_000)
                        ? mintedAssetNames.includes(handle.hex) 
                        : false 
                    : mintedAssetNames.includes(handle.hex)

                if (isDatumToken(assetName)) {
                    if (!isDatumSource(utxo as CustodyUTxO)) {
                        this.holdDatum(utxo, assetDetails.assetLabel!, handle as HeldHandle, existingHandle as HeldHandle | undefined, handles, holders);
                        continue;
                    }
                    if ((handle as HeldHandle).unverified_datum) (handle as HeldHandle).unverified_datum = false;
                }

                switch (assetDetails.assetLabel) {
                    case null:
                    case AssetNameLabel.NONE:
                    case AssetNameLabel.LBL_222:
                        // if (!existingHandle && !isMintTx) {
                        //     Logger.log({ message: `Handle was updated but there is no existing handle in storage with name: ${name}`, category: LogCategory.INFO, event: 'saveHandleUpdate.noHandleFound' });
                        // }

                        if (utxo.slot < handle.updated_slot_number && isMintTx) {
                            handle.created_slot_number = Math.min(handle.created_slot_number, utxo.slot, existingHandle?.created_slot_number ?? Number.POSITIVE_INFINITY);
                        }
                        if (utxo.slot >= handle.updated_slot_number || !handle.utxo) {
                            // check if existing handle has a utxo. If it does, we may have a double mint.
                            // Rollback repair intentionally re-applies canonical state over a known-stale
                            // utxo pointer, so skip this check when the caller flags the repair path —
                            // otherwise every repair falsely inflates amount and breaks the burn threshold.
                            if (!options?.suppressDoubleMintDetection && isMintTx && existingHandle?.utxo && existingHandle?.utxo != utxo.id) {
                                handle.amount = (handle.amount ?? 1) + 1;
                                if (handle.name != 'mydexaccounts') // The one double mint we had when half of Cardano nodes disconnected/restarted at 2023-01-22T00:09:00Z. Both the doublemint and what caused it on our side have been remedied
                                    Logger.log({ message: `POSSIBLE DOUBLE MINT! Name: ${name} | Old UTxO ${existingHandle?.utxo} | Old Slot: ${existingHandle.created_slot_number} | New UTxO: ${utxo.id} | New Slot: ${utxo.slot}`, category: LogCategory.NOTIFY, event: 'saveHandleUpdate.utxoAlreadyExists'});
                            }
                            handle.updated_slot_number = utxo.slot;
                            handle.script = utxo.script;
                            handle.datum = isDatumEndpointEnabled() && utxo.datum ? utxo.datum : undefined;
                            handle.has_datum = !!utxo.datum;
                            handle.lovelace = utxo.lovelace;
                            handle.utxo = utxo.id;
                            handle.resolved_addresses!.ada = utxo.address;
                            handle = new UpdatedOwnerHandle(handle);
                        }
                        break;
                    case AssetNameLabel.LBL_000:
                    {
                        if (utxo.slot >= handle.updated_slot_number) {
                            handle.handle_type = HandleType.VIRTUAL_SUBHANDLE;
                            handle.updated_slot_number = utxo.slot;
                            handle.reference_utxo = utxo.id;
                            handle.utxo = utxo.id;

                            if (!utxo.datum) {
                                Logger.log({ message: `No datum for Virtual SubHandle token ${handle.name}`, category: LogCategory.NOTIFY, event: 'processScannedHandleInfo.virtualSubHandle.noDatum' });
                            }
                            else {
                                const { projectAttributes } = this.buildPersonalizationData(handle, utxo.datum); // <- handle is mutated
                                handle.resolved_addresses = {
                                    ...projectAttributes?.resolved_addresses,
                                    ada: bech32FromHex(projectAttributes!.resolved_addresses!.ada.replace('0x', ''), isTestnet)
                                }
                                handle.virtual = projectAttributes?.virtual ? { expires_time: projectAttributes.virtual.expires_time, public_mint: !!projectAttributes.virtual.public_mint } : undefined
                            }
                        }
                        break;
                    }
                    case AssetNameLabel.LBL_001:
                        Logger.log({ message: `LBL_001 processing: name=${handle.name} slot=${utxo.slot} updated_slot=${handle.updated_slot_number} hasDatum=${!!utxo.datum} datumLen=${utxo.datum?.length ?? 0}`, category: LogCategory.INFO, event: 'processScannedHandleInfo.subHandle.debug' });
                        if (utxo.slot >= handle.updated_slot_number) {
                            if (!existingHandle) {
                                // There should always be an existing root handle for a subhandle
                                // Logger.log({ message: `Cannot save subhandle settings for ${name} because root handle does not exist`, event: 'this.saveSubHandleSettingsChange', category: LogCategory.INFO });
                                // return;
                            }

                            if (!utxo.datum) {
                                Logger.log({ message: `No datum for SubHandle token ${handle.name}`,  category: LogCategory.ERROR, event: 'processScannedHandleInfo.subHandle.noDatum'});
                                // No settings datum to parse, but the registry must still record this 001
                                // token's PRESENCE — the registry value tracks CIP-67 label prefixes, not
                                // datum validity. `break` out of the switch (NOT `continue`) so the
                                // post-switch registry-label block AND save() still run; a `continue` here
                                // dropped a datum-less 001 (e.g. the legacy f0ff settings token `water`)
                                // from the registry, leaving the api MPT root one key short of chain.
                                // Default the resolved address first so the post-switch holder build /
                                // save() don't NPE on a handle whose only asset is this datum-less token.
                                if (!handle.resolved_addresses) {
                                    handle.resolved_addresses = { ada: existingHandle?.resolved_addresses?.ada ?? '' };
                                }
                                break;
                            }

                            // TODO: change to utxo_id to utxo and update handle.me to requst /subhandle-settings/utxo
                            handle.subhandle_settings = {
                                ...(this.parseSubHandleSettingsDatum(utxo.datum)),
                                utxo_id: utxo.id
                            }
                            handle.updated_slot_number = utxo.slot;
                            if (!handle.resolved_addresses) {
                                handle.resolved_addresses = { ada: '' };
                            }
                        }
                        break;
                    case AssetNameLabel.LBL_100:
                    {
                        if (utxo.slot >= handle.updated_slot_number) {
                            handle.reference_utxo = utxo.id;
                            if (!utxo.datum) {
                                Logger.log({ message: `No datum for reference token ${handle.name}`, category: LogCategory.ERROR, event: 'processScannedHandleInfo.referenceToken.noDatum' });
                                continue;
                            }

                            const { projectAttributes } = this.buildPersonalizationData(handle, utxo.datum); // <- handle is mutated

                            handle.resolved_addresses = {
                                ...projectAttributes?.resolved_addresses,
                                ada: existingHandle?.resolved_addresses?.ada ?? ''
                            }
                        }
                        break;
                    }
                    // Registry-only labels (002/003/004): their presence is recorded in the registry value by the
                    // block below. They never own, move, or change a Handle's address, UTxO, or personalization —
                    // a 004 client registration sits at its own holding script, not with the owner.
                    case AssetNameLabel.LBL_002:
                    case AssetNameLabel.LBL_003:
                    case AssetNameLabel.LBL_004:
                        break;
                    default:
                        Logger.log({ message: `Unknown asset: ${handle.name}`, category: LogCategory.ERROR, event: 'processScannedHandleInfo.unknownAssetName' });
                }

                // WS1 asset-label registry: record presence of a tracked label (001-004) on this
                // handle. Idempotent — a re-scan or a multi-minted 001 ("ignore anything more than
                // one") collapses to a single set member, matching the on-chain registry value.
                if (isRegistryLabel(assetDetails.assetLabel)) {
                    const label = `${assetDetails.assetLabel}`.toLowerCase();
                    // A token the on-chain fold never counted must also be cleared from state stored before the
                    // exclusion existed, or it keeps feeding the root (a reindex clones the stored record).
                    handle.registry_labels = isFoldedRegistryLabel(NETWORK, name, label)
                        ? ensureLabel(handle.registry_labels ?? '', label)
                        : ensureNoLabel(handle.registry_labels ?? '', label);
                }

                const holder = buildHolderInfo(handle.resolved_addresses.ada)
                
                handle.holder = holder.address
                handle.holder_type = holder.type

                this.updateHolder(handle, holders);
                
                if (existingHandle && existingHandle.holder !== handle.holder) {
                    this._removeHandleFromHolder(existingHandle.holder, name, holders)
                }
                
                handles?.set(handle.name, handle);
                this.save(handle, existingHandle);

                // if (['ap@adaprotocol', 'b-263-54'].some(n => n == handle.name))
                //     debugLog('PROCESSED SCANNED INFO END', slotNumber, handle) 
            }  
        }
    }

    // The token is not held at a verified script: change nothing the record serves, mark it and alert once.
    private holdDatum(utxo: UTxOWithTxInfo, assetLabel: string, built: HeldHandle, existing?: HeldHandle, handles?: Map<string, StoredHandle>, holders?: Map<string, HolderHandleNames>) {
        const name = built.name;
        // A rebuild reports one summary instead.
        if (!existing?.unverified_datum && !(this.store as { isRebuilding?: () => boolean }).isRebuilding?.()) {
            Logger.log({ message: `Datum not applied for ${name}: its token is not held at an approved script (${utxo.id}). Serving the last verified values.`, category: LogCategory.ERROR, event: 'handle.unverifiedDatum' });
        }
        // A virtual SubHandle with no verified history (clean rebuild) stays taken and has no address. Never the holder's.
        if (!existing && assetLabel !== AssetNameLabel.LBL_000) return;
        const held: HeldHandle = { ...(existing ?? built), unverified_datum: true };
        const needsIndexes = !existing || !!held.rebuild_indexes;
        delete held.rebuild_indexes;
        if (!existing) {
            held.handle_type = HandleType.VIRTUAL_SUBHANDLE;
            held.resolved_addresses = { ada: '' };
            held.utxo = '';
        }
        if (needsIndexes) {
            this.updateHolder(held, holders);
            this.save(held);
        } else {
            this.store.setHashOnIndex(IndexNames.HANDLE, name, held);
        }
        handles?.set(name, held);
    }

    public save(handle: StoredHandle | RewoundHandle | UpdatedOwnerHandle, oldHandle?: StoredHandle) {
        const {
            name,
            rarity,
            og_number,
            characters,
            numeric_modifiers,
            length,
            resolved_addresses: { ada },
            updated_slot_number
        } = handle;

        // if (['ap@adaprotocol', 'b-263-54'].some(n => n == handle.name))
        //     debugLog('SAVE CALLED FOR', handle.updated_slot_number, handle)

        const payment_key_hash = getPaymentKeyHash(ada)!;
        const old_payment_key_hash = getPaymentKeyHash(oldHandle?.resolved_addresses.ada!)!;
        const ogFlag = og_number > 0;
        handle.payment_key_hash = payment_key_hash;
        handle.drep = buildDrep(ada, handle.id_hash?.replace('0x', ''));

        // This could return null if it is a pre-Shelley address (not bech32)
        const decodedAddress = decodeAddress(handle.holder);
        if (decodedAddress) {
            const hashOfStakeKeyHash = handle.id_hash ? handle.id_hash.replace('0x', '').slice(34) : crypto.createHash('md5').update(decodedAddress, 'hex').digest('hex')
            this.store.addValueToIndexedSet(IndexNames.HASH_OF_STAKE_KEY_HASH, hashOfStakeKeyHash, handle.name);
        }

        // Set the main index (SAVES THE HANDLE)
        this.store.setHashOnIndex(IndexNames.HANDLE, name, handle);

        // WS1 registry: mirror the label set into the small derived hash, but only when it changes,
        // so the per-tick MPT root build reads every set in one HGETALL while the (vast) majority of
        // handles — which hold no tracked label — never touch this hash.
        if (handle.registry_labels !== oldHandle?.registry_labels) {
            this.registryStore.setHandleRegistryLabels?.(name, handle.registry_labels ?? '');
        }

        // set all one-to-many indexes
        this.store.addValueToIndexedSet(IndexNames.RARITY, rarity, name);
        this.store.addValueToIndexedSet(IndexNames.CHARACTER, characters, name);
        this.store.addValueToIndexedSet(IndexNames.NUMERIC_MODIFIER, numeric_modifiers, name);
        this.store.addValueToIndexedSet(IndexNames.LENGTH, length, name);
        // handle_type can shift during a handle's lifetime (e.g. HANDLE → VIRTUAL_SUBHANDLE
        // on LBL_000 processing); without this cleanup the old bucket keeps the handle name
        // forever and searches filtered by handle_type return ghost results.
        if (oldHandle && oldHandle.handle_type !== handle.handle_type) {
            this.store.removeValueFromIndexedSet(IndexNames.HANDLE_TYPE, oldHandle.handle_type, name);
        }
        this.store.addValueToIndexedSet(IndexNames.HANDLE_TYPE, handle.handle_type, name);

        if (name.includes('@')) {
            const rootHandle = name.split('@')[1];
            this.store.addValueToIndexedSet(IndexNames.SUBHANDLE, rootHandle, name);
        }

        // Single source of truth shared with the API's `is_personalized` view-model field,
        // so this PERSONALIZED index and the per-handle field can never disagree.
        const personalized = isHandlePersonalized(handle);

        // remove the old - these can change over time
        this.store.removeValueFromIndexedSet(IndexNames.OG, Number(!ogFlag), name);
        this.store.removeValueFromIndexedSet(IndexNames.PERSONALIZED, Number(!personalized), name);
        this.store.removeValueFromIndexedSet(IndexNames.ADDRESS, oldHandle?.resolved_addresses.ada!, name); 
        this.store.removeValueFromIndexedSet(IndexNames.PAYMENT_KEY_HASH, old_payment_key_hash, name);
        // SLOT is a ZSET keyed by handle name with slot as score. The prior code passed the
        // *ordinal* to removeValuesFromOrderedSet, which ran ZREM against the stringified slot
        // number — a no-op that never matched the actual member (the handle name). Worse, for
        // a handle whose name happens to equal the slot string (rare but possible), it would
        // accidentally remove the wrong record. ZADD below updates the score for the existing
        // member idempotently, but we keep this defensive ZREM-by-name for cleanliness.
        this.store.removeValuesFromOrderedSet(IndexNames.SLOT, name);
        
        // add the new
        this.store.addValueToIndexedSet(IndexNames.PERSONALIZED, Number(personalized), name);
        this.store.addValueToIndexedSet(IndexNames.OG, Number(ogFlag), name);
        this.store.addValueToIndexedSet(IndexNames.ADDRESS, ada, name);
        this.store.addValueToIndexedSet(IndexNames.PAYMENT_KEY_HASH, payment_key_hash, name);
        this.store.addValueToOrderedSet(IndexNames.SLOT, updated_slot_number, name);
    }

    public getDefaultHandle(holderHandles: Set<string>): StoredHandle | undefined {
        // If we know that the address is from a known owner, e.g. jpg.store, then just return the first handle
        // This is to avoid thousands of handles being iterated through for known owners with massive amounts of handles
        const handles = [...holderHandles];

        // This is a performance workaround. It effecttively filters out marketplaces where default doesn't matter
        // Marketplaces make up about 25% of Handle holders, so every paginated result is slowed down by them
        if (handles.length > 1000) return this.store.getHashFromIndex(IndexNames.HANDLE, handles[0]) as StoredHandle;

        const storedHandles = (this.store.pipeline(() => {
            holderHandles.forEach((name) => {
                this.store.getHashFromIndex(IndexNames.HANDLE, name)
            });
        }) as (StoredHandle | undefined)[]);
        const existingStoredHandles = storedHandles.filter((handle): handle is StoredHandle => !!handle);
        if (!existingStoredHandles.length) return;

        // OG if no default set
        const ogHandle = this._sortOGHandle(existingStoredHandles);
        if (ogHandle) return ogHandle;
    
        // filter shortest length from handles
        const sortedHandlesByLength = this._sortedByLength(existingStoredHandles);
        if (sortedHandlesByLength.length == 1) return sortedHandlesByLength[0];
    
        // earliest created slot if same length
        const sortedHandlesBySlot = this._sortByCreatedSlotNumber(sortedHandlesByLength);
        if (sortedHandlesBySlot.length == 1) return sortedHandlesBySlot[0];
    
        //Alphabetical if minted same time
        return this._sortAlphabetically(sortedHandlesBySlot);
    }

    public async getPersonalization(handle: StoredHandle | null | undefined): Promise<IPersonalization | undefined> {
        let personalization = handle?.personalization;
        const refUtxo = handle?.reference_utxo ? this.getUTxO(handle.reference_utxo) : null;
        // A reference token without a readable datum has nothing newer to say than the stored record.
        if (handle && refUtxo?.datum) {
            Logger.local(`'REFUTXO', ${refUtxo}`)
            const { projectAttributes } = this.buildPersonalizationData(handle, refUtxo.datum);
            Logger.local(`'PROJECTATTRIBUTES', ', ${projectAttributes}`)
            personalization = await this._buildPersonalization({ 
                personalizationDatum: projectAttributes!, 
                personalization: handle.personalization ?? { validated_by: '', trial: true, nsfw: true } 
            });
        }
        Logger.local(`'REFERENCE', ', ${handle?.reference_utxo}`)
        Logger.local(`'PERSONALIZATION', ', ${personalization}`)
        return personalization
    }
    
    public async getStartingPoint(utxoFunctions: UTxOFunctions, failed = false): Promise<Point | null> {
        return this.store.getStartingPoint(utxoFunctions , failed);
    }

    public getUTxO(utxoId: string): UTxOWithTxInfo | null {
        return this.store.getHashFromIndex(IndexNames.UTXO, utxoId) as UTxOWithTxInfo | null;
    }

    private _buildHandle(handle: Partial<StoredHandle>, data?: IHandleMetadata): StoredHandle {
        const {name, hex, policy} = handle;
        if (!name || !hex || !policy) {
            throw new Error(`_buildHandle: "name", "hex", and "policy" are required properties. Given: ${JSON.stringify({name, hex, policy})}`);
        }
        if (!hex.endsWith(Buffer.from(name).toString('hex'))) {
            throw new Error('_buildHandle: invalid hex for Handle name');
        }
        const address = handle.resolved_addresses?.ada;
        const slotNumber = handle.updated_slot_number ?? (handle.created_slot_number ?? 0);

        // calculated
        handle.length = name.length;
        handle.rarity = getRarity(name);
        handle.characters = buildCharacters(name);
        handle.numeric_modifiers = buildNumericModifiers(name);
        handle.created_slot_number = (handle.created_slot_number ?? slotNumber);
        handle.updated_slot_number = (handle.updated_slot_number ?? slotNumber);
        handle.payment_key_hash = address ? (getPaymentKeyHash(address))! : '';
        handle.handle_type = handle.handle_type ?? (name.includes('@') ? HandleType.NFT_SUBHANDLE : HandleType.HANDLE);
        handle.image = data?.image ?? (handle.image ?? '');
        handle.standard_image = handle.standard_image ?? handle.image ?? data?.image ?? '';
        handle.version = Number(((data as any)?.core ?? data)?.version ?? (handle.version ?? 0));
        handle.sub_characters = name.includes('@') ? buildCharacters(name.split('@')[0]) : undefined;
        handle.sub_length = name.includes('@') ? name.split('@')[0].length : undefined;
        handle.sub_numeric_modifiers = name.includes('@') ? buildNumericModifiers(name.split('@')[0]) : undefined;
        handle.sub_rarity = name.includes('@') ? getRarity(name.split('@')[0]) : undefined;
        handle.datum = isDatumEndpointEnabled() ? handle.datum ?? undefined : undefined;
        handle.has_datum = !!handle.datum;
        
        // defaults
        handle.amount = handle.amount ?? 1;
        handle.og_number = Number(handle.og_number ?? MINTED_OG_LIST[handle.name!] ?? 0);
        handle.standard_image_hash = handle.standard_image_hash ?? handle.image_hash ?? '';
        handle.image_hash = handle.image_hash ?? '';
        handle.holder = handle.holder ?? '';
        handle.holder_type = handle.holder_type ?? '';
        handle.utxo = handle.utxo ?? '';
        handle.lovelace = Number(handle.lovelace ?? 0);
        handle.has_datum = handle.has_datum ?? false;
        handle.svg_version = handle.svg_version ?? '0';
        return handle as StoredHandle;
    }

    /**
     * @description Mutates handle - adding personalization data
     */
    public buildPersonalizationData = (handle: StoredHandle, datum: string): { nftAttributes: IHandleMetadata | null; projectAttributes: IPzDatumConvertedUsingSchema | null; } => {
        const decodedDatum = decodeCborToJson({ cborString: datum, schema: handleDatumSchema });
        const datumObject = typeof decodedDatum === 'string' ? JSON.parse(decodedDatum) : decodedDatum;
        const { constructor_0 } = datumObject;

        const getHandleType = (hex: string): HandleType => {
            if (hex.startsWith(AssetNameLabel.LBL_000)) {
                return HandleType.VIRTUAL_SUBHANDLE;
            }

            if (hex.startsWith(AssetNameLabel.LBL_222) && handle.name.includes('@')) {
                return HandleType.NFT_SUBHANDLE;
            }

            return HandleType.HANDLE;
        };

        const requiredMetadata: IHandleMetadata = {
            name: '',
            image: '',
            mediaType: '',
            og: 0,
            og_number: 0,
            rarity: '',
            length: 0,
            characters: '',
            numeric_modifiers: '',
            version: 0,
            handle_type: getHandleType(handle.hex)
        };

        const requiredProperties: IPzDatum = {
            standard_image: '',
            default: 0,
            last_update_address: '',
            validated_by: '',
            image_hash: '',
            standard_image_hash: '',
            svg_version: '',
            agreed_terms: '',
            migrate_sig_required: 0,
            trial: 0,
            nsfw: 0
        };

        const getMissingKeys = (object: any, requiredObject: any): string[] =>
            Object.keys(requiredObject).reduce<string[]>((memo, key) => {
                if (!Object.keys(object).includes(key)) {
                    memo.push(key);
                }
                return memo;
            }, []);

        if (constructor_0 && Array.isArray(constructor_0) && constructor_0.length === 3) {
            const nftAttributes: IHandleMetadata = constructor_0[0];
            const projectAttributes: IPzDatumConvertedUsingSchema = constructor_0[2];
            const missingMetadata = getMissingKeys(nftAttributes, requiredMetadata);
            if (missingMetadata.length > 0) {
                //Logger.log({ category: LogCategory.INFO, message: `${handle} missing metadata keys: ${missingMetadata.join(', ')}`, event: 'buildValidDatum.missingMetadata' });
            }

            const missingDatum = getMissingKeys(projectAttributes, requiredProperties);
            if (missingDatum.length > 0) {
                //Logger.log({ category: LogCategory.INFO, message: `${handle} missing datum keys: ${missingDatum.join(', ')}`, event: 'buildValidDatum.missingDatum' });
            }

            handle.og_number = nftAttributes?.og_number ?? 0;
            handle.image_hash = projectAttributes?.image_hash ?? ''
            handle.standard_image_hash = projectAttributes?.standard_image_hash ?? ''
            handle.image = nftAttributes?.image ?? ''
            handle.version = nftAttributes?.version ?? handle.version;
            handle.standard_image = projectAttributes?.standard_image ?? ''
            handle.bg_image = projectAttributes?.bg_image
            handle.bg_asset = projectAttributes?.bg_asset
            handle.pfp_image = projectAttributes?.pfp_image
            handle.pfp_asset = projectAttributes?.pfp_asset
            handle.svg_version = projectAttributes?.svg_version ?? ''
            handle.default = projectAttributes?.default == true
            handle.last_update_address = projectAttributes?.last_update_address
            handle.original_address = projectAttributes?.original_address
            handle.id_hash = projectAttributes?.id_hash
            handle.pz_enabled = projectAttributes?.pz_enabled
            handle.last_edited_time = projectAttributes?.last_edited_time

            return {
                nftAttributes,
                projectAttributes
            };
        }

        Logger.log({ category: LogCategory.ERROR, message: `${handle.name} invalid metadata: ${JSON.stringify(datumObject)}`, event: 'buildValidDatum.invalidMetadata' });

        return {
            nftAttributes: null,
            projectAttributes: null
        };
    };

    private _removeHandleFromHolder(holderAddress: string, handleName: string, holders?: Map<string, HolderHandleNames>) {
        if (holderAddress == null) return;
        holders?.get(holderAddress)?.delete(handleName)
        this.store.removeValueFromIndexedSet(IndexNames.HOLDER, holderAddress, handleName);
        this.store.removeValueFromIndexedSet(IndexNames.DEFAULT_HANDLE, holderAddress, handleName);

        const remainingHandles = holders ? holders.get(holderAddress) : this.store.getValuesFromIndexedSet(IndexNames.HOLDER, holderAddress)
        if (remainingHandles?.size) {
            this.store.addValueToOrderedSet(IndexNames.HOLDER_COUNT, remainingHandles.size, holderAddress);
        } else {
            // `remainingHandles` said this holder has nothing left. That signal is unreliable
            // for two reasons: (a) a caller-supplied `holders` map (bulk reindex/import) can be
            // partial/stale — only a subset of the holder's handles seeded; (b) on the burn path
            // (no map) getValuesFromIndexedSet is a deferred SMEMBERS that returns EMPTY inside a
            // pipeline, so we ALWAYS land here during burns. Trusting it would DEL the entire
            // reverse-list key even though the live store still holds OTHER handles for this
            // stake — the reverse-list collapse. Decide from the live store instead.
            //
            // scard is pipeline-safe (executes synchronously mid-batch) but reflects PRE-batch
            // cardinality — it can't see sibling SREMs queued earlier in THIS pipeline (e.g.
            // several handles of one stake burned in one block). Subtract those pending removals
            // so we keep the key iff handles survive the flush, and wipe cleanly (no orphan
            // HOLDER_COUNT) when this pipeline empties it.
            const storeWithGuards = this.store as IApiStore & {
                getIndexedSetSize?: (index: IndexNames, key: string | number) => number;
                getPipelinePendingHolderRemovals?: (holderAddress: string | number) => number;
            };
            const liveSize = storeWithGuards.getIndexedSetSize?.(IndexNames.HOLDER, holderAddress);
            const pendingRemovals = storeWithGuards.getPipelinePendingHolderRemovals?.(holderAddress) ?? 0;
            const remainingAfterFlush = liveSize != null ? liveSize - pendingRemovals : undefined;
            if (remainingAfterFlush != null && remainingAfterFlush > 0) {
                this.store.addValueToOrderedSet(IndexNames.HOLDER_COUNT, remainingAfterFlush, holderAddress);
            } else {
                holders?.delete(holderAddress);
                this.store.removeValuesFromOrderedSet(IndexNames.HOLDER_COUNT, holderAddress);
                this.store.removeKeyFromIndex(IndexNames.HOLDER, holderAddress);
            }
        }
        
        const oldDecodedAddress = decodeAddress(holderAddress);
        if (oldDecodedAddress) {
            // if there is an old stake key hash, remove it from the index
            const oldHashOfStakeKeyHash = crypto.createHash('md5').update(oldDecodedAddress, 'hex').digest('hex')
            this.store.removeValueFromIndexedSet(IndexNames.HASH_OF_STAKE_KEY_HASH, oldHashOfStakeKeyHash, handleName);     
        }
    }

    private _sortOGHandle = (handles: StoredHandle[]): StoredHandle | null => {
        // filter by OG
        const ogHandles = handles.filter((handle) => handle.og_number);
        if (ogHandles.length > 0) {
            // sort by the OG number
            ogHandles.sort((a, b) => a.og_number - b.og_number);
            return ogHandles[0];
        }

        return null;
    };

    private _sortedByLength = (handles: StoredHandle[]): StoredHandle[] => {
        const groupedHandles = handles.reduce<Record<string, StoredHandle[]>>((acc, handle) => {
            const length = handle.name.length;
            if (!acc[length]) {
                acc[length] = [];
            }
            acc[length].push(handle);
            return acc;
        }, {});

        // sort grouped handles by updated_slot_number key
        const groupedHandleKeys = Object.keys(groupedHandles);
        groupedHandleKeys.sort((a, b) => parseInt(a) - parseInt(b));
        const [firstKey] = groupedHandleKeys;
        return groupedHandles[firstKey] ?? [];
    };

    private _sortByCreatedSlotNumber = (handles: StoredHandle[]): StoredHandle[] => {
        // group handles by updated_slot_number
        const groupedHandles = handles.reduce<Record<string, StoredHandle[]>>((acc, handle) => {
            const createdSlotNumber = handle.created_slot_number;
            if (!acc[createdSlotNumber]) {
                acc[createdSlotNumber] = [];
            }
            acc[createdSlotNumber].push(handle);
            return acc;
        }, {});

        // sort grouped handles by updated_slot_number key
        const groupedHandleKeys = Object.keys(groupedHandles);
        groupedHandleKeys.sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
        const [firstKey] = groupedHandleKeys;
        return groupedHandles[firstKey] ?? [];
    };

    private _sortAlphabetically = (handles: StoredHandle[]): StoredHandle | undefined => {
        const sortedHandles = [...handles];
        sortedHandles.sort((a, b) => a.name.localeCompare(b.name));
        return sortedHandles[0];
    };

    private _getDataFromIPFSLink = async ({ link, schema }: { link?: string; schema?: any }): Promise<any | undefined> => {
        if (!link?.startsWith('ipfs://') || blackListedIpfsCids.includes(link)) return;

        const cid = link.split('ipfs://')[1];
        return await decodeCborFromIPFSFile(`${cid}`, schema);
    };

    private _buildPersonalization = async ({ personalizationDatum, personalization }: BuildPersonalizationInput): Promise<IPersonalization> => {

        if (!personalizationDatum) {
            return personalization
        }

        const { portal, designer, socials, validated_by, trial, nsfw } = personalizationDatum;

        // start timer for ipfs calls
        // const ipfsTimer = Date.now();

        const ipfsPortal = await this._getDataFromIPFSLink({ link: portal, schema: portalSchema });
        const ipfsDesigner = await this._getDataFromIPFSLink({ link: designer, schema: designerSchema });
        const ipfsSocials = await this._getDataFromIPFSLink({ link: socials, schema: socialsSchema });

        // stop timer for ipfs calls
        // const endIpfsTimer = Date.now() - ipfsTimer;
        // Logger.log({
        //     message: `IPFS calls took ${endIpfsTimer}ms`,
        //     category: LogCategory.INFO,
        //     event: 'buildPersonalization.ipfsTime'
        // });

        const updatedPersonalization: IPersonalization = {
            ...personalization,
            validated_by,
            trial,
            nsfw
        };

        if (ipfsDesigner) {
            updatedPersonalization.designer = ipfsDesigner;
        }

        if (ipfsPortal) {
            updatedPersonalization.portal = ipfsPortal;
        }

        if (ipfsSocials) {
            updatedPersonalization.socials = ipfsSocials;
        }

        // add vendor settings
        // if (ipfsVendor) {
        //     updatedPersonalization.vendor = ipfsVendor;
        // }

        return updatedPersonalization;
    };

    public parseSubHandleSettingsDatum(datum: string) {
        try {
            const decodedSettings = decodeCborToJson({ cborString: datum, schema: subHandleSettingsDatumSchema });

            const buildTypeSettings = (typeSettings: any): ISubHandleTypeSettings => {
                return {
                    public_minting_enabled: typeSettings[0],
                    pz_enabled: typeSettings[1],
                    tier_pricing: typeSettings[2],
                    default_styles: typeSettings[3],
                    save_original_address: typeSettings[4]
                };
            };

            const settings: ISubHandleSettings = {
                nft: buildTypeSettings(decodedSettings[0]),
                virtual: buildTypeSettings(decodedSettings[1]),
                buy_down_price: decodedSettings[2],
                buy_down_paid: decodedSettings[3],
                buy_down_percent: decodedSettings[4],
                agreed_terms: decodedSettings[5],
                migrate_sig_required: decodedSettings[6],
                payment_address: decodedSettings[7]
            };

            return settings
        }
        catch (error: any) {
            Logger.log({ message: `Error decoding SubHandle owner settings datum: ${error.message}`, category: LogCategory.ERROR, event: 'handleRepository.parseSubHandleSettingsDatum' });
            return {};
        }
    }
    // Used for unit testing
    Internal = {
        buildPersonalization: this._buildPersonalization.bind(this),
        buildHandle: this._buildHandle.bind(this),
        sortOGHandle: this._sortOGHandle.bind(this),
        sortedByLength: this._sortedByLength.bind(this),
        sortByCreatedSlotNumber: this._sortByCreatedSlotNumber.bind(this),
        sortAlphabetically: this._sortAlphabetically.bind(this),
        removeHandleFromHolder: this._removeHandleFromHolder.bind(this)
    }
}
