/** The operators a column kernel answers. */
export type ColumnarComparisonOperator = '==' | '!=' | '>' | '>=' | '<' | '<=' | 'in' | '!in' | 'has' | '!has';
type Comparable = string | number | boolean | bigint;
type OrderingOperator = '>' | '>=' | '<' | '<=';

/** Whether a value matches, built once per leaf. */
export type ValueMatcher = (value: Comparable) => boolean;

const MATCHES_NOTHING: ValueMatcher = () => false;
const MATCHES_ANYTHING: ValueMatcher = () => true;

/** Normalizes the value to a Comparable type for consistent processing. */
export function normalizeComparable(value: unknown): Comparable | undefined {
    if (typeof value === 'bigint') return Number(value);
    if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') return value;
    return undefined;
}

/** The operators that compare a value. */
export type ValueComparisonOperator = Exclude<ColumnarComparisonOperator, 'has' | '!has'>;

// Returns true if the value is null or undefined
function isNullOperand(value: unknown): boolean {
    return value === null || value === undefined;
}

/** Returns true if the operator matches a value that is missing, for the given operands. */
export function matchesNull(operator: ValueComparisonOperator, value: readonly unknown[]): boolean {
    switch (operator) {
        case '==':
            return value.every(isNullOperand);
        case '!=':
            return !value.every(isNullOperand);
        case 'in':
            return value.some(isNullOperand);
        case '!in':
            return !value.some(isNullOperand);
        default:
            return false;
    }
}

/** Converts integers to numbers, rounding one outside the safe range as MVT does. */
function narrow(value: Comparable): Comparable {
    return typeof value === 'bigint' ? Number(value) : value;
}

/** Orders numbers and integers, other types yield NaN and fail every relational operator. */
function numericKey(value: Comparable): number {
    if (typeof value === 'number') return value;
    if (typeof value === 'bigint') return Number(value);
    return Number.NaN;
}

/** Booleans only order against booleans, other types yield NaN. */
function booleanKey(value: Comparable): number {
    return typeof value === 'boolean' ? Number(value) : Number.NaN;
}

function createEqualityMatcher(operand: unknown, isNegated: boolean): ValueMatcher {
    const matchValue = normalizeComparable(operand);
    // An operand without a comparable value equals nothing
    if (matchValue === undefined) return isNegated ? MATCHES_ANYTHING : MATCHES_NOTHING;

    // Only numeric operands can match an integer value, so only they narrow
    if (typeof matchValue === 'number') {
        return isNegated ? (value) => narrow(value) !== matchValue : (value) => narrow(value) === matchValue;
    }
    return isNegated ? (value) => value !== matchValue : (value) => value === matchValue;
}
function createMembershipMatcher(operands: readonly unknown[], isNegated: boolean): ValueMatcher {
    // Hash the operands once so membership is a single lookup
    const matchValues = new Set<unknown>();
    for (const operand of operands) {
        const matchValue = normalizeComparable(operand);
        if (matchValue !== undefined) matchValues.add(matchValue);
    }
    if (matchValues.size === 0) return isNegated ? MATCHES_ANYTHING : MATCHES_NOTHING;

    return isNegated ? (value) => !matchValues.has(narrow(value)) : (value) => matchValues.has(narrow(value));
}

function createOrderingMatcher(operator: OrderingOperator, operand: unknown): ValueMatcher {
    const threshold = normalizeComparable(operand);

    if (typeof threshold === 'string') {
        switch (operator) {
            case '>':
                return (value) => typeof value === 'string' && value > threshold;
            case '>=':
                return (value) => typeof value === 'string' && value >= threshold;
            case '<':
                return (value) => typeof value === 'string' && value < threshold;
            default:
                return (value) => typeof value === 'string' && value <= threshold;
        }
    }

    // Numbers, integers and booleans order numerically, other operands become NaN
    const keyOf = typeof threshold === 'boolean' ? booleanKey : numericKey;
    const target =
        typeof threshold === 'number' ? threshold : typeof threshold === 'boolean' ? Number(threshold) : Number.NaN;

    switch (operator) {
        case '>':
            return (value) => keyOf(value) > target;
        case '>=':
            return (value) => keyOf(value) >= target;
        case '<':
            return (value) => keyOf(value) < target;
        default:
            return (value) => keyOf(value) <= target;
    }
}

/** The matcher of `operator` with the operands `values`, for a value that is present. */
export function createValueMatcher(operator: ValueComparisonOperator, values: readonly unknown[]): ValueMatcher {
    switch (operator) {
        case '==':
            return createEqualityMatcher(values[0], false);
        case '!=':
            return createEqualityMatcher(values[0], true);
        case 'in':
            return createMembershipMatcher(values, false);
        case '!in':
            return createMembershipMatcher(values, true);
        case '>':
        case '>=':
        case '<':
        case '<=':
            return createOrderingMatcher(operator, values[0]);
        default:
            throw new Error(`Unsupported operator: ${operator}`);
    }
}
