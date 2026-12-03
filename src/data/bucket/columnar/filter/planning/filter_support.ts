import {planColumnFilter} from './filter_plan.ts';
import {COMPOUND_OPERATORS} from './filter_operands.ts';
import {warnOnce} from '../../../../../util/util.ts';

import type {FilterSpecification} from '@maplibre/maplibre-gl-style-spec';
import type {TileEncoding} from '../../../../../source/worker_source.ts';

/** The innermost part of `filter` that cannot be planned, so that the warning names it instead of the whole filter. */
function findOffendingNode(filter: unknown, zoom: number): unknown {
    if (!Array.isArray(filter) || filter.length === 0) return filter;
    if (COMPOUND_OPERATORS.has(filter[0])) {
        for (let i = 1; i < filter.length; i++) {
            const child = filter[i];
            if (planColumnFilter(child as FilterSpecification, zoom) === undefined) return findOffendingNode(child, zoom);
        }
    }
    return filter;
}

/**
 * Whether a layer is filtered on the columns: its tile is MLT and its filter can be planned at `zoom`.
 * A filter that cannot be planned is reported once, with the part of it that the columns cannot answer.
 */
export function isColumnarFilterSupported(
    encoding: TileEncoding | undefined,
    filter: FilterSpecification | undefined,
    zoom: number,
    layerId: string
): boolean {
    if (encoding !== 'mlt') return false;
    if (planColumnFilter(filter, zoom) !== undefined) return true;
    warnOnce(`layer "${layerId}": filter is not supported: ${JSON.stringify(findOffendingNode(filter, zoom))}`);
    return false;
}
