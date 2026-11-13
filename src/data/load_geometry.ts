import {warnOnce, clamp} from '../util/util.ts';
import {EXTENT} from './extent.ts';

import type Point from '@mapbox/point-geometry';
import type {VectorTileFeatureLike} from '@maplibre/vt-pbf';

const BITS = 15;

/**
 * The largest supported coordinate value. While visible coordinates are within [0, EXTENT], tiles may
 * theoretically contain coordinates within [-Infinity, Infinity]. The range is limited by the number of
 * bits used to represent a coordinate.
 */
export const MAX_COORDINATE: number = Math.pow(2, BITS - 1) - 1;

/** The smallest supported coordinate value, see {@link MAX_COORDINATE}. */
export const MIN_COORDINATE: number = -MAX_COORDINATE - 1;

/**
 * Loads a geometry from a VectorTileFeatureLike and scales it to the common extent
 * used internally.
 * @param feature - the vector tile feature to load
 */
export function loadGeometry(feature: VectorTileFeatureLike): Point[][] {
    const scale = EXTENT / feature.extent;
    const geometry = feature.loadGeometry();
    for (const ring of geometry) {
        for (const point of ring) {
            // round here because mapbox-gl-native uses integers to represent
            // points and we need to do the same to avoid rendering differences.
            const x = Math.round(point.x * scale);
            const y = Math.round(point.y * scale);

            point.x = clamp(x, MIN_COORDINATE, MAX_COORDINATE);
            point.y = clamp(y, MIN_COORDINATE, MAX_COORDINATE);

            if (x < point.x || x > point.x + 1 || y < point.y || y > point.y + 1) {
                // warn when exceeding allowed extent except for the 1-px-off case
                // https://github.com/mapbox/mapbox-gl-js/issues/8992
                warnOnce('Geometry exceeds allowed extent, reduce your vector tile buffer size');
            }
        }
    }
    return geometry;
}
