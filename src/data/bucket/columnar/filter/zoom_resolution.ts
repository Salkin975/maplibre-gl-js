import {
    COMPARISON_OPERATORS,
    COMPOUND_OPERATORS,
    EXISTENCE_OPERATORS,
    MEMBERSHIP_OPERATORS,
    normalizeComparisonValue,
    normalizeLiteralMembershipValue
} from './filter_operands.ts';

/** Replaces `["zoom"]` with the zoom level and folds a leaf whose target is then a literal to a boolean. */
export function resolveZoomExpression(expression: unknown, zoom: number): unknown {
    if (!Array.isArray(expression)) return expression;

    const operator = expression[0] as string;
    if (operator === 'zoom' && expression.length === 1) return zoom;

    if (COMPOUND_OPERATORS.has(operator)) {
        return [operator, ...expression.slice(1).map(child => resolveZoomExpression(child, zoom))];
    }

    if (
        COMPARISON_OPERATORS.has(operator) ||
        MEMBERSHIP_OPERATORS.has(operator) ||
        EXISTENCE_OPERATORS.has(operator) ||
        operator === 'match'
    ) {
        const resolvedExpression = [operator, ...expression.slice(1).map(child => resolveZoomExpression(child, zoom))];
        return foldLiteralLeaf(resolvedExpression);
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

    return literalMatches(operator, targetValue, comparisonValues);
}

type Comparable = string | number | boolean;

function isComparable(value: unknown): value is Comparable {
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

/**
 * Compares two literals with the semantics the columns compare a value with: strictly typed equality,
 * ordering only between two strings, two numbers or two booleans.
 */
function literalMatches(operator: string, target: unknown, values: readonly unknown[]): boolean {
    switch (operator) {
        case '==':
            return isComparable(values[0]) && target === values[0];
        case '!=':
            return !(isComparable(values[0]) && target === values[0]);
        case 'in':
            return values.some(value => isComparable(value) && target === value);
        case '!in':
            return !values.some(value => isComparable(value) && target === value);
    }

    const threshold = values[0];
    if (!isComparable(threshold) || typeof target !== typeof threshold) return false;
    const left = typeof target === 'boolean' ? Number(target) : target as number | string;
    const right = typeof threshold === 'boolean' ? Number(threshold) : threshold;
    switch (operator) {
        case '>':
            return left > right;
        case '>=':
            return left >= right;
        case '<':
            return left < right;
        default:
            return left <= right;
    }
}
