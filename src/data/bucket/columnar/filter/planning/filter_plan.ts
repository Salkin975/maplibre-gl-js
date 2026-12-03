import {convertFilter} from '@maplibre/maplibre-gl-style-spec';
import {resolveZoomExpression} from './zoom_resolution.ts';
import {COMPARISON_OPERATORS, ORDERING_OPERATORS, normalizeComparisonValue, normalizeLiteralMembershipValue} from './filter_operands.ts';

import type {FilterSpecification} from '@maplibre/maplibre-gl-style-spec';

/** What a leaf reads: a property, the geometry type or the feature id. */
export type FilterTarget = {kind: 'property'; name: string} | {kind: 'geometry-type'} | {kind: 'id'};

/** The operator of a leaf, applied to its target. */
export type LeafOperator = '==' | '!=' | '>' | '>=' | '<' | '<=' | 'in' | '!in' | 'has' | '!has';

/** A leaf compares what `target` reads with `values`, one value for a comparison, the list for `in`, none for `has`. */
export type FilterPlanLeaf = {
    kind: 'leaf';
    operator: LeafOperator;
    target: FilterTarget;
    values: unknown[];
};

/** Whether the type `typeof` names for a property or the id is `typeName`. */
export type FilterPlanTypeCheck = {
    kind: 'type-check';
    target: Exclude<FilterTarget, {kind: 'geometry-type'}>;
    typeName: string;
    isNegated: boolean;
};

/**
 * A style filter at one zoom, reduced to the filters the columns of an MLT layer answer: comparisons,
 * membership, presence, geometry type and type checks, combined with `all`, `any` and `none`.
 */
export type FilterPlan =
    | {kind: 'constant'; value: boolean}
    | FilterPlanLeaf
    | FilterPlanTypeCheck
    | {kind: 'compound'; operator: 'all' | 'any' | 'none'; children: FilterPlan[]};

function constant(value: boolean): FilterPlan {
    return {kind: 'constant', value};
}

function leaf(operator: LeafOperator, target: FilterTarget, values: unknown[]): FilterPlanLeaf {
    return {kind: 'leaf', operator, target, values};
}

function compound(operator: 'all' | 'any' | 'none', children: FilterPlan[]): FilterPlan {
    return {kind: 'compound', operator, children};
}

/** Geometry types are names, so they have no order. */
function isOrderingOnGeometryType(target: FilterTarget, operator: string): boolean {
    return target.kind === 'geometry-type' && ORDERING_OPERATORS.has(operator);
}

function planExpressionTarget(expression: unknown): FilterTarget | undefined {
    if (!Array.isArray(expression)) return undefined;
    const targetKind = expression[0];
    if (targetKind === 'get' && expression.length === 2 && typeof expression[1] === 'string') {
        return {kind: 'property', name: expression[1]};
    }
    if (targetKind === 'geometry-type' && expression.length === 1) return {kind: 'geometry-type'};
    if (targetKind === 'id' && expression.length === 1) return {kind: 'id'};
    return undefined;
}

function planMatch(expression: readonly unknown[]): FilterPlanLeaf | undefined {
    const target = planExpressionTarget(expression[1]);
    if (!target) return undefined;

    const fallbackValue = expression[expression.length - 1];
    if (typeof fallbackValue !== 'boolean') return undefined;

    const trueValues: unknown[] = [];
    const falseValues: unknown[] = [];

    for (let i = 2; i < expression.length - 1; i += 2) {
        const label = expression[i];
        const outputValue = expression[i + 1];
        if (typeof outputValue !== 'boolean') return undefined;

        const bucket = outputValue ? trueValues : falseValues;
        if (Array.isArray(label)) {
            bucket.push(...label);
        } else {
            bucket.push(label);
        }
    }

    return leaf(fallbackValue ? '!in' : 'in', target, fallbackValue ? falseValues : trueValues);
}

function planTypeCheck(expression: readonly unknown[], isNegated: boolean): FilterPlanTypeCheck | undefined {
    if (expression.length !== 3) return undefined;
    const probeExpression = expression[1];
    if (!Array.isArray(probeExpression) || probeExpression[0] !== 'typeof' || probeExpression.length !== 2) return undefined;

    const typeName = expression[2];
    if (typeof typeName !== 'string') return undefined;

    const target = planExpressionTarget(probeExpression[1]);
    if (!target || target.kind === 'geometry-type') return undefined;
    return {kind: 'type-check', target, typeName, isNegated};
}

/** A `case` keeps first-match-wins: each branch also requires that no earlier test matched. */
function planCase(expression: readonly unknown[]): FilterPlan | undefined {
    if (expression.length < 4 || expression.length % 2 !== 0) return undefined;

    const branches: FilterPlan[] = [];
    const negatedPriorTests: FilterPlan[] = [];

    for (let i = 1; i < expression.length - 1; i += 2) {
        const testExpression = planExpression(expression[i]);
        const outputExpression = planExpression(expression[i + 1]);
        if (!testExpression || !outputExpression) return undefined;

        branches.push(compound('all', [...negatedPriorTests, testExpression, outputExpression]));
        negatedPriorTests.push(compound('none', [testExpression]));
    }

    const fallbackExpression = planExpression(expression[expression.length - 1]);
    if (!fallbackExpression) return undefined;

    branches.push(compound('all', [...negatedPriorTests, fallbackExpression]));
    return compound('any', branches);
}

/** A leaf on the target `expression[1]` with `values`, `undefined` if either cannot be planned. */
function planTargetLeaf(operator: LeafOperator, expression: readonly unknown[], values: unknown[] | undefined): FilterPlanLeaf | undefined {
    const target = planExpressionTarget(expression[1]);
    if (!target || !values || isOrderingOnGeometryType(target, operator)) return undefined;
    return leaf(operator, target, values);
}

function planExpressionComparison(operator: LeafOperator, expression: readonly unknown[]): FilterPlanLeaf | undefined {
    if (expression.length !== 3) return undefined;
    return planTargetLeaf(operator, expression, normalizeComparisonValue(expression[2]));
}

function planExpressionMembership(expression: readonly unknown[]): FilterPlanLeaf | undefined {
    return planTargetLeaf('in', expression, normalizeLiteralMembershipValue(expression));
}

function planExpressionChildren(expression: readonly unknown[]): FilterPlan[] | undefined {
    const children: FilterPlan[] = [];
    for (let i = 1; i < expression.length; i++) {
        const child = planExpression(expression[i]);
        if (!child) return undefined;
        children.push(child);
    }
    return children;
}

/** Plans a filter in expression syntax, `undefined` if the columns cannot answer it. */
function planExpression(expression: unknown): FilterPlan | undefined {
    if (typeof expression === 'boolean') return constant(expression);
    if (!Array.isArray(expression)) return undefined;
    const operator = expression[0] as string;

    if (operator === '==' || operator === '!=') {
        const typeCheck = planTypeCheck(expression, operator === '!=');
        if (typeCheck) return typeCheck;
    }

    if (COMPARISON_OPERATORS.has(operator)) return planExpressionComparison(operator as LeafOperator, expression);
    if (operator === 'in') return planExpressionMembership(expression);

    if (operator === 'has') {
        if (expression.length !== 2 || typeof expression[1] !== 'string') return undefined;
        return leaf('has', {kind: 'property', name: expression[1]}, []);
    }

    if (operator === 'all' || operator === 'any' || operator === '!') {
        if (operator === '!' && expression.length !== 2) return undefined;
        const children = planExpressionChildren(expression);
        if (!children) return undefined;
        return compound(operator === '!' ? 'none' : operator, children);
    }

    if (operator === 'match') return planMatch(expression);
    if (operator === 'case') return planCase(expression);

    return undefined;
}

type CachedPlan = {value: FilterPlan | undefined};

type CachedFilterEntry = {
    hasZoomReference: boolean;
    constant?: CachedPlan;
    /** One slot per zoom level, `undefined` = not planned yet, `value` `undefined` = not supported. */
    byZoom: Array<CachedPlan | undefined>;
};

const planCache = new WeakMap<object, CachedFilterEntry>();

const ALWAYS_TRUE: FilterPlan = constant(true);

function containsZoomReference(expression: unknown): boolean {
    if (!Array.isArray(expression)) return false;
    if (expression[0] === 'zoom' && expression.length === 1) return true;
    for (let i = 1; i < expression.length; i++) {
        if (containsZoomReference(expression[i])) return true;
    }
    return false;
}

/**
 * Plans a filter of either syntax. The style spec's `convertFilter` decides the syntax once for the whole
 * filter, as `featureFilter` does, and turns a legacy filter into an expression.
 */
function planFilter(filter: FilterSpecification, zoom: number): FilterPlan | undefined {
    return planExpression(resolveZoomExpression(convertFilter(filter), zoom));
}

/**
 * The plan of `filter` at `zoom`, or `undefined` if the columns cannot answer the filter and the layer
 * has to be filtered by rows. Plans are cached per filter object and zoom.
 */
export function planColumnFilter(filter: FilterSpecification | undefined | null, zoom: number): FilterPlan | undefined {
    if (filter === undefined || filter === null) return ALWAYS_TRUE;
    if (typeof filter === 'boolean') return constant(filter);
    if (typeof filter !== 'object') return undefined;

    let entry = planCache.get(filter);
    if (!entry) {
        entry = {hasZoomReference: containsZoomReference(filter), byZoom: []};
        planCache.set(filter, entry);
    }

    if (!entry.hasZoomReference) {
        entry.constant ??= {value: planFilter(filter, zoom)};
        return entry.constant.value;
    }
    entry.byZoom[zoom] ??= {value: planFilter(filter, zoom)};
    return entry.byZoom[zoom].value;
}

/** The names of the properties `plan` reads, so that only those columns need to be decoded. */
export function planPropertyNames(plan: FilterPlan): string[] {
    const names = new Set<string>();
    const collect = (node: FilterPlan) => {
        if (node.kind === 'compound') {
            for (const child of node.children) collect(child);
        } else if (node.kind !== 'constant' && node.target.kind === 'property') {
            names.add(node.target.name);
        }
    };
    collect(plan);
    return [...names];
}
