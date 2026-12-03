import {ConstSelectionVector, FlatSelectionVector} from '@maplibre/mlt';
import {scanSelection} from '../selection_vector_utils.ts';
import {
    createValueMatcher,
    matchesNull,
    normalizeComparable,
    type ColumnarComparisonOperator,
    type ValueComparisonOperator,
} from './value_matcher.ts';

import type {MltColumnType, MltNamedColumn, SelectionVector} from '@maplibre/mlt';

/** Narrows an incoming selection in place, or scans every feature when there is none. */
export type LeafExecutor = (selection?: SelectionVector) => SelectionVector;

type NumberArray = Int8Array | Uint8Array | Int32Array | Uint32Array | Float32Array | Float64Array;

const NUMBER_TYPES = new Set<MltColumnType>(['i8', 'u8', 'i32', 'u32', 'i64', 'u64', 'f32', 'f64']);

/** Whether feature `index` has a value, `present` is one bit per feature and left out when all have one. */
function hasValue(present: Uint8Array | undefined, index: number): boolean {
    return present === undefined || ((present[index >> 3] >> (index & 7)) & 1) === 1;
}

/** What `typeof` says of a value of the column, as the style spec names it. */
export function columnTypeName(column: MltNamedColumn): string {
    if (column.type === 'string') return 'string';
    if (column.type === 'bool') return 'boolean';
    return 'number';
}

/** Returns the executor of a leaf on a column of the column contract, built once per leaf. */
export function resolveColumnExecutor(
    column: MltNamedColumn,
    numFeatures: number,
    operator: ColumnarComparisonOperator,
    values: readonly unknown[],
): LeafExecutor {
    const present = column.present;

    if (operator === 'has' || operator === '!has') {
        const shouldBePresent = operator === 'has';
        return (selection) =>
            scanSelection(numFeatures, (index) => hasValue(present, index) === shouldBePresent, selection);
    }

    const isNullMatch = matchesNull(operator, values);
    if ('codes' in column) {
        return resolveCodesExecutor(column.codes, column.dictionary, numFeatures, operator, values, present);
    }
    if (column.type === 'string') return resolveScanExecutor(column.values, present, numFeatures, operator, values);

    if (column.type === 'bool') {
        const raw = column.values;
        return resolveScanExecutor((index) => raw[index] === 1, present, numFeatures, operator, values);
    }

    const raw = column.values;
    if (NUMBER_TYPES.has(column.type) && !isBigIntArray(raw)) {
        const numberExecutor = resolveNumberExecutor(raw, present, numFeatures, operator, values, isNullMatch);
        if (numberExecutor) return numberExecutor;
    }
    return resolveScanExecutor((index) => raw[index], present, numFeatures, operator, values);
}

function isBigIntArray(values: unknown): values is BigInt64Array | BigUint64Array {
    return values instanceof BigInt64Array || values instanceof BigUint64Array;
}

type ValueReader = ((index: number) => unknown) | ArrayLike<unknown>;

function resolveScanExecutor(
    reader: ValueReader,
    present: Uint8Array | undefined,
    numFeatures: number,
    operator: ValueComparisonOperator,
    values: readonly unknown[],
): LeafExecutor {
    const matchesValue = createValueMatcher(operator, values);
    const isNullMatch = matchesNull(operator, values);
    const read = typeof reader === 'function' ? reader : (index: number) => reader[index];
    return (selection) =>
        scanSelection(
            numFeatures,
            (index) => {
                if (!hasValue(present, index)) return isNullMatch;
                const value = normalizeComparable(read(index));
                return value === undefined ? isNullMatch : matchesValue(value);
            },
            selection,
        );
}

/**
 * Fast path for a comparison of a number column with a number operand, it compares the raw values
 * directly. Same result as the generic matcher.
 */
function resolveNumberExecutor(
    raw: NumberArray,
    present: Uint8Array | undefined,
    numFeatures: number,
    operator: ValueComparisonOperator,
    values: readonly unknown[],
    isNullMatch: boolean,
): LeafExecutor | undefined {
    const operand = values[0];
    if (values.length !== 1 || typeof operand !== 'number') return undefined;

    let matches: (index: number) => boolean;
    switch (operator) {
        case '==':
            matches = (index) => (hasValue(present, index) ? raw[index] === operand : isNullMatch);
            break;
        case '!=':
            matches = (index) => (hasValue(present, index) ? raw[index] !== operand : isNullMatch);
            break;
        case '>':
            matches = (index) => (hasValue(present, index) ? raw[index] > operand : isNullMatch);
            break;
        case '>=':
            matches = (index) => (hasValue(present, index) ? raw[index] >= operand : isNullMatch);
            break;
        case '<':
            matches = (index) => (hasValue(present, index) ? raw[index] < operand : isNullMatch);
            break;
        case '<=':
            matches = (index) => (hasValue(present, index) ? raw[index] <= operand : isNullMatch);
            break;
        default:
            return undefined;
    }
    return (selection) => scanSelection(numFeatures, matches, selection);
}

/** The matcher runs once per dictionary entry, then every feature is one lookup of its code. */
function resolveCodesExecutor(
    codes: Uint32Array,
    dictionary: readonly string[],
    numFeatures: number,
    operator: ValueComparisonOperator,
    values: readonly unknown[],
    present?: Uint8Array,
): LeafExecutor {
    const matchesValue = createValueMatcher(operator, values);
    const matchingCodes = new Uint8Array(dictionary.length);
    for (let code = 0; code < dictionary.length; code++) {
        if (matchesValue(dictionary[code])) matchingCodes[code] = 1;
    }
    const isNullMatch = matchesNull(operator, values);
    return (selection: SelectionVector | undefined) =>
        scanDictionaryCodes(numFeatures, codes, matchingCodes, present, isNullMatch, selection);
}

/**
 * Selects the rows whose dictionary code is marked in `matchingCodes`, and the rows without a value
 * if `isNullMatch`. A flat `selection` is narrowed in place.
 */
function scanDictionaryCodes(
    size: number,
    indices: Uint32Array,
    matchingCodes: Uint8Array,
    presentBits: Uint8Array | undefined,
    isNullMatch: boolean,
    selection?: SelectionVector,
): SelectionVector {
    if (selection instanceof FlatSelectionVector) {
        const selectedIndices = selection.selectionValues();
        const limit = selection.limit;
        let writeIndex = 0;
        for (let i = 0; i < limit; i++) {
            const index = selectedIndices[i];
            if (dictionaryRowMatches(index, indices, matchingCodes, presentBits, isNullMatch)) {
                selectedIndices[writeIndex++] = index;
            }
        }
        selection.setLimit(writeIndex);
        return selection;
    }
    if (selection?.limit === 0) return selection;

    const selectedIndices = new Uint32Array(size);
    let writeIndex = 0;
    for (let index = 0; index < size; index++) {
        if (dictionaryRowMatches(index, indices, matchingCodes, presentBits, isNullMatch)) {
            selectedIndices[writeIndex++] = index;
        }
    }
    if (writeIndex === 0) return ConstSelectionVector.empty(size);
    if (writeIndex === size) return ConstSelectionVector.full(size);
    return new FlatSelectionVector(selectedIndices, writeIndex);
}

function dictionaryRowMatches(
    index: number,
    indices: Uint32Array,
    matchingCodes: Uint8Array,
    presentBits: Uint8Array | undefined,
    isNullMatch: boolean,
): boolean {
    if (presentBits !== undefined && ((presentBits[index >> 3] >> (index & 7)) & 1) === 0) return isNullMatch;
    return matchingCodes[indices[index]] !== 0;
}
