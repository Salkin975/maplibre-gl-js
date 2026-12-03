import {
    COMPARISON_OPERATORS,
    COMPOUND_OPERATORS,
    EXISTENCE_OPERATORS,
    MEMBERSHIP_OPERATORS,
    normalizeComparisonValue,
    normalizeLiteralMembershipValue
} from './filter_operands.ts';
import {createValueMatcher, normalizeComparable, type ValueComparisonOperator} from '../columns/value_matcher.ts';

/** `expression` with `["zoom"]` replaced in each of its operands. */
function resolveOperands(expression: unknown[], zoom: number): unknown[] {
    return [expression[0], ...expression.slice(1).map(child => resolveZoomExpression(child, zoom))];
}

/** Replaces `["zoom"]` with the zoom level and folds a leaf whose target is then a literal to a boolean. */
export function resolveZoomExpression(expression: unknown, zoom: number): unknown {
    if (!Array.isArray(expression)) return expression;

    const operator = expression[0] as string;
    if (operator === 'zoom' && expression.length === 1) return zoom;

    if (COMPOUND_OPERATORS.has(operator)) return resolveOperands(expression, zoom);

    if (
        COMPARISON_OPERATORS.has(operator) ||
        MEMBERSHIP_OPERATORS.has(operator) ||
        EXISTENCE_OPERATORS.has(operator) ||
        operator === 'match'
    ) {
        return foldLiteralLeaf(resolveOperands(expression, zoom));
    }

    return expression;
}

/**
 * The boolean a leaf evaluates to when its target is a literal number, boolean or null, otherwise the leaf
 * unchanged. A string target is a property name, not a literal. A presence test of a literal is always
 * true, and `match` is left as it is.
 */
function foldLiteralLeaf(expression: unknown[]): unknown {
    const operator = expression[0] as string;
    const targetValue = expression[1];

    if (Array.isArray(targetValue) || typeof targetValue === 'string') return expression;
    if (operator === 'has' || operator === '!has') return operator === 'has';
    if (operator === 'match') return expression;

    const comparisonValues = MEMBERSHIP_OPERATORS.has(operator) ?
        normalizeLiteralMembershipValue(expression) :
        normalizeComparisonValue(expression[2]);
    if (!comparisonValues) return expression;

    return literalMatches(operator as ValueComparisonOperator, targetValue, comparisonValues);
}

/**
 * Compares two literals with the semantics the columns compare a value with (`createValueMatcher`): strictly
 * typed equality, ordering only between two strings, two numbers or two booleans. A target that is not a
 * comparable value, such as null, equals nothing.
 */
function literalMatches(operator: ValueComparisonOperator, target: unknown, values: readonly unknown[]): boolean {
    const value = normalizeComparable(target);
    if (value === undefined) return operator === '!=' || operator === '!in';
    return createValueMatcher(operator, values)(value);
}
