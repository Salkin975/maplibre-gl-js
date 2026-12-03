import {complementSelection, unionSelectionVectors} from '../selection_vector_utils.ts';

import type {SelectionVector} from '@maplibre/mlt';
import type {ColumnFilter, ColumnTarget} from './column_filter.ts';
import type {FilterPlan, FilterPlanLeaf} from './filter_plan.ts';

function noFeatures(featureCount: number): SelectionVector {
    return unionSelectionVectors([], featureCount);
}

function everyFeature(featureCount: number, candidates: SelectionVector | undefined): SelectionVector {
    return candidates ?? complementSelection(noFeatures(featureCount), featureCount);
}

/** Whether a leaf operand is null. */
function isNull(value: unknown): boolean {
    return value === null || value === undefined;
}

/**
 * Runs one leaf. A leaf on the geometry type is an equality or a membership test, or their negation.
 * The column filters never select a feature without a value. The style spec matches such a feature for
 * `==` null, `!=` a value that is not null, `in` a list with null and `!in` a list without null, so
 * those leaves add the features without a value.
 */
function runLeaf(leaf: FilterPlanLeaf, columns: ColumnFilter, candidates: SelectionVector | undefined): SelectionVector {
    const featureCount = columns.featureCount;
    const complement = (selection: SelectionVector) => complementSelection(selection, featureCount, candidates);
    const values = leaf.values;

    if (leaf.target.kind === 'geometry-type') {
        const selection = columns.geometryType(values as string[], candidates);
        return leaf.operator === '!=' || leaf.operator === '!in' ? complement(selection) : selection;
    }

    const target: ColumnTarget = leaf.target;
    const missing = () => complement(columns.has(target, candidates));
    const withMissing = (selection: SelectionVector) => unionSelectionVectors([selection, missing()], featureCount);
    const membership = () => (values.some(isNull) ?
        withMissing(columns.in(target, values.filter(value => !isNull(value)), candidates)) :
        columns.in(target, values, candidates));

    switch (leaf.operator) {
        case 'in':
            return membership();
        case '!in':
            return complement(membership());
        case 'has':
            return columns.has(target, candidates);
        case '!has':
            return missing();
        case '==':
            return isNull(values[0]) ? missing() : columns.compare(target, '==', values[0], candidates);
        case '!=':
            return isNull(values[0]) ? columns.has(target, candidates) : withMissing(columns.compare(target, '!=', values[0], candidates));
        default:
            return columns.compare(target, leaf.operator, values[0], candidates);
    }
}

function runAny(children: FilterPlan[], columns: ColumnFilter, candidates: SelectionVector | undefined): SelectionVector {
    return unionSelectionVectors(children.map(child => runFilterPlan(child, columns, candidates)), columns.featureCount);
}

/**
 * The features of a layer that `plan` selects, read with the filters of the layer's columns. With
 * `candidates`, only those features are tested. Within `all`, each child tests only the features the
 * children before it kept.
 */
export function runFilterPlan(plan: FilterPlan, columns: ColumnFilter, candidates?: SelectionVector): SelectionVector {
    switch (plan.kind) {
        case 'constant':
            return plan.value ? everyFeature(columns.featureCount, candidates) : noFeatures(columns.featureCount);
        case 'leaf':
            return runLeaf(plan, columns, candidates);
        case 'type-check': {
            const selection = columns.typeOf(plan.target, plan.typeName, candidates);
            return plan.isNegated ? complementSelection(selection, columns.featureCount, candidates) : selection;
        }
    }

    switch (plan.operator) {
        case 'all': {
            let selection = candidates;
            for (const child of plan.children) {
                selection = runFilterPlan(child, columns, selection);
                if (selection.limit === 0) break;
            }
            return selection ?? everyFeature(columns.featureCount, undefined);
        }
        case 'any':
            return runAny(plan.children, columns, candidates);
        case 'none':
            return complementSelection(runAny(plan.children, columns, candidates), columns.featureCount, candidates);
    }
}
