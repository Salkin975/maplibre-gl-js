import {ConstSelectionVector, FlatSelectionVector, SINGLE_PART_GEOMETRY_TYPE} from '@maplibre/mlt';
import {intersectSelectionVectors, scanSelection} from '../selection_vector_utils.ts';
import {matchesNull, type ValueComparisonOperator} from './value_matcher.ts';
import {columnTypeName, resolveColumnExecutor, type LeafExecutor} from './column_kernel.ts';

import type {MltColumnLayer, MltNamedColumn, SelectionVector} from '@maplibre/mlt';

/** A property column by its name, or the feature ids. */
export type ColumnTarget = {kind: 'property'; name: string} | {kind: 'id'};

/** The operators of {@link ColumnFilter.compare}. */
export type CompareOperator = '==' | '!=' | '<' | '<=' | '>' | '>=';

/**
 * The filters of one layer of the column contract. Each method returns the features that match, in feature order.
 * With `candidates`, a method tests only those features and returns a subset of them; `candidates` is left as it was.
 * A property the layer has no column for counts as missing on every feature.
 */
export interface ColumnFilter {
    readonly featureCount: number;
    /** Compares each value with `value`, a missing value only matches `!=` a value that is not null. */
    compare(
        target: ColumnTarget,
        operator: CompareOperator,
        value: unknown,
        candidates?: SelectionVector,
    ): SelectionVector;
    /** Whether each value is one of `values`, a missing value matches if `values` holds null. */
    in(target: ColumnTarget, values: readonly unknown[], candidates?: SelectionVector): SelectionVector;
    /** Whether each feature has a value. */
    has(target: ColumnTarget, candidates?: SelectionVector): SelectionVector;
    /** Whether each geometry is one of `types`, named as in GeoJSON. A multi-part geometry matches its single-part name. */
    geometryType(types: readonly string[], candidates?: SelectionVector): SelectionVector;
    /** Whether each value has the type `typeName`, named as the style spec's `typeof` names it. */
    typeOf(target: ColumnTarget, typeName: string, candidates?: SelectionVector): SelectionVector;
}

const GEOMETRY_TYPE_BY_NAME: Record<string, SINGLE_PART_GEOMETRY_TYPE> = {
    Point: SINGLE_PART_GEOMETRY_TYPE.POINT,
    MultiPoint: SINGLE_PART_GEOMETRY_TYPE.POINT,
    LineString: SINGLE_PART_GEOMETRY_TYPE.LINESTRING,
    MultiLineString: SINGLE_PART_GEOMETRY_TYPE.LINESTRING,
    Polygon: SINGLE_PART_GEOMETRY_TYPE.POLYGON,
    MultiPolygon: SINGLE_PART_GEOMETRY_TYPE.POLYGON,
};

/** The multi-part geometry type is the single-part one plus three. */
const MULTI_PART_OFFSET = 3;

/** The feature ids as a column, so the same kernels as for the properties run on them. */
function idColumn(layer: MltColumnLayer): MltNamedColumn | undefined {
    const ids = layer.ids;
    if (!ids) return undefined;
    if (ids.values instanceof Float64Array) {
        return {name: '$id', type: 'f64', values: ids.values, ...(ids.present && {present: ids.present})};
    }
    return {name: '$id', type: 'u64', values: ids.values, ...(ids.present && {present: ids.present})};
}

function findColumn(layer: MltColumnLayer, target: ColumnTarget): MltNamedColumn | undefined {
    if (target.kind === 'id') return idColumn(layer);
    // Like the lazy property lookup, the last column of a name wins
    for (let index = layer.properties.length - 1; index >= 0; index--) {
        if (layer.properties[index].name === target.name) return layer.properties[index];
    }
    return undefined;
}

/** A copy the kernels can narrow in place, so the caller's candidates stay as they were. */
function ownCandidates(candidates: SelectionVector | undefined): SelectionVector | undefined {
    if (!candidates || candidates instanceof ConstSelectionVector) return candidates;
    return new FlatSelectionVector(candidates.selectionValues().slice(0, candidates.limit));
}

/** Every candidate or none, for an answer that is the same for every feature. */
function constantSelection(isMatch: boolean, featureCount: number, candidates?: SelectionVector): SelectionVector {
    const selection = isMatch ? ConstSelectionVector.full(featureCount) : ConstSelectionVector.empty(featureCount);
    return candidates ? intersectSelectionVectors(ownCandidates(candidates), selection) : selection;
}

/** Runs `executor` on a copy of `candidates`, see {@link ownCandidates}. */
function scanCandidates(executor: LeafExecutor, candidates: SelectionVector | undefined): SelectionVector {
    return executor(ownCandidates(candidates));
}

/** The filters of `layer`, see {@link ColumnFilter}. */
export function columnFilter(layer: MltColumnLayer): ColumnFilter {
    const featureCount = layer.featureCount;

    function valueFilter(
        target: ColumnTarget,
        operator: ValueComparisonOperator,
        values: readonly unknown[],
        candidates: SelectionVector | undefined,
    ): SelectionVector {
        const column = findColumn(layer, target);
        if (!column) return constantSelection(matchesNull(operator, values), featureCount, candidates);
        return scanCandidates(resolveColumnExecutor(column, featureCount, operator, values), candidates);
    }

    return {
        featureCount,
        compare(target, operator, value, candidates) {
            return valueFilter(target, operator, [value], candidates);
        },
        in(target, values, candidates) {
            return valueFilter(target, 'in', values, candidates);
        },
        has(target, candidates) {
            const column = findColumn(layer, target);
            if (!column) return constantSelection(false, featureCount, candidates);
            return scanCandidates(resolveColumnExecutor(column, featureCount, 'has', []), candidates);
        },
        geometryType(types, candidates) {
            const isMatchingType = new Uint8Array(2 * MULTI_PART_OFFSET + 1);
            for (const name of types) {
                const type = GEOMETRY_TYPE_BY_NAME[name];
                if (type === undefined) continue;
                isMatchingType[type] = 1;
                isMatchingType[type + MULTI_PART_OFFSET] = 1;
            }
            const geometryTypes = layer.geometry.types;
            return scanSelection(
                featureCount,
                (index) => isMatchingType[geometryTypes[index]] === 1,
                ownCandidates(candidates),
            );
        },
        typeOf(target, typeName, candidates) {
            const column = findColumn(layer, target);
            if (!column) return constantSelection(typeName === 'null', featureCount, candidates);
            const columnType = columnTypeName(column);
            const present = column.present;
            if (!present) return constantSelection(typeName === columnType, featureCount, candidates);
            // A feature without a value is null, the others have the type of the column
            const matchesPresent = typeName === columnType;
            const matchesMissing = typeName === 'null';
            return scanSelection(
                featureCount,
                (index) => (((present[index >> 3] >> (index & 7)) & 1) === 1 ? matchesPresent : matchesMissing),
                ownCandidates(candidates),
            );
        },
    };
}
