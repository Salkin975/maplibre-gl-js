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

/** Runs one leaf. A leaf on the geometry type is an equality or a membership test, or their negation. */
function runLeaf(leaf: FilterPlanLeaf, columns: ColumnFilter, candidates: SelectionVector | undefined): SelectionVector {
    const complement = (selection: SelectionVector) => complementSelection(selection, columns.featureCount, candidates);
    const values = leaf.values;

    if (leaf.target.kind === 'geometry-type') {
        const selection = columns.geometryType(values as string[], candidates);
        return leaf.operator === '!=' || leaf.operator === '!in' ? complement(selection) : selection;
    }

    const target: ColumnTarget = leaf.target;
    switch (leaf.operator) {
        case 'in':
            return columns.in(target, values, candidates);
        case '!in':
            return complement(columns.in(target, values, candidates));
        case 'has':
            return columns.has(target, candidates);
        case '!has':
            return complement(columns.has(target, candidates));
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
