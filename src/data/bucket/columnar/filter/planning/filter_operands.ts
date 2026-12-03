export const COMPARISON_OPERATORS: ReadonlySet<string> = new Set(['==', '!=', '>', '>=', '<', '<=']);
export const ORDERING_OPERATORS: ReadonlySet<string> = new Set(['>', '>=', '<', '<=']);
export const MEMBERSHIP_OPERATORS: ReadonlySet<string> = new Set(['in', '!in']);
export const EXISTENCE_OPERATORS: ReadonlySet<string> = new Set(['has', '!has']);
export const COMPOUND_OPERATORS: ReadonlySet<string> = new Set(['all', 'any', 'none', '!', 'case']);

/** The comparison operand as a one-value list, unwrapping `["literal", value]`; `undefined` for an expression. */
export function normalizeComparisonValue(comparisonValue: unknown): unknown[] | undefined {
    if (!Array.isArray(comparisonValue)) return [comparisonValue];
    if (comparisonValue[0] === 'literal' && comparisonValue.length === 2) return [comparisonValue[1]];
    return undefined;
}

/** The value list of `["in", target, ["literal", [...]]]`, `undefined` for any other haystack. */
export function normalizeLiteralMembershipValue(expression: readonly unknown[]): unknown[] | undefined {
    const literalValues = expression[2];
    if (!Array.isArray(literalValues)) return undefined;
    return literalValues[0] === 'literal' ? (literalValues[1] as unknown[]) : undefined;
}
