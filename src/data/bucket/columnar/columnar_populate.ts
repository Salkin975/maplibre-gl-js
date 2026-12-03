import {layerColumns} from '@maplibre/mlt';
import {columnFilter} from './filter/columns/column_filter.ts';
import {planColumnFilter, planPropertyNames} from './filter/planning/filter_plan.ts';
import {isColumnarFilterSupported} from './filter/planning/filter_support.ts';
import {runFilterPlan} from './filter/execution/run_filter_plan.ts';
import {loadGeometry} from '../../load_geometry.ts';
import {warnOnce} from '../../../util/util.ts';

import type Point from '@mapbox/point-geometry';
import type {FilterSpecification} from '@maplibre/maplibre-gl-style-spec';
import type {VectorTileFeatureLike} from '@maplibre/vt-pbf';
import type {FeatureTable, SelectionVector} from '@maplibre/mlt';
import type {BucketFeature, BucketParameters, IndexedFeature} from '../../bucket.ts';
import type {TypedStyleLayer} from '../../../style/style_layer/typed_style_layer.ts';
import type {FeatureIndex} from '../../feature_index.ts';
import type {MLTVectorTileLayer} from '../../../source/vector_tile_mlt.ts';

/** Resolves the geometry of one feature. */
type GeometryResolver = (feature: VectorTileFeatureLike, index: number) => Point[][];

/** Whether a bucket populates from the columns, see `Bucket.isColumnar`. */
export function isColumnarBucket({encoding, layers, zoom}: BucketParameters<TypedStyleLayer>): boolean {
    return isColumnarFilterSupported(encoding, layers[0].filter, zoom, layers[0].id);
}

/** Whether `populate()` was given rows rather than an MLT layer. */
export function isRowFeatureList(features: IndexedFeature[] | MLTVectorTileLayer): features is IndexedFeature[] {
    return Array.isArray(features);
}

/**
 * The features of `featureTable` that `filter` selects, read from the columns of the properties the
 * filter reads. Throws if the filter cannot be planned, which {@link isColumnarBucket} rules out.
 */
export function selectColumnarFeatures(featureTable: FeatureTable, filter: FilterSpecification | undefined, zoom: number): SelectionVector {
    const plan = planColumnFilter(filter, zoom);
    if (!plan) {
        throw new Error('Columnar bucket filter could not be planned. isColumnarBucket() should have caught this earlier.');
    }
    const columns = layerColumns(featureTable, {properties: planPropertyNames(plan), stringCodes: true}, {lazyGeometry: true});
    return runFilterPlan(plan, columnFilter(columns));
}

/** The geometry of `feature`, or none with a warning when it cannot be decoded. */
export function loadGeometryOrEmpty(feature: VectorTileFeatureLike): Point[][] {
    try {
        return loadGeometry(feature);
    } catch (error) {
        warnOnce(`MLT feature ${feature.id ?? '(no id)'} could not be decoded into a geometry and was rendered empty: ${(error as Error).message}`);
        return [];
    }
}

/**
 * Materializes the features `selection` selects into `BucketFeature`s, with the id `featureIndex`
 * resolves and the sort key when one is given. `features` receives each source feature under its index.
 */
export function materializeSelectedFeatures(
    sourceLayer: MLTVectorTileLayer,
    selection: SelectionVector,
    sourceLayerIndex: number,
    featureIndex: FeatureIndex,
    options: {
        resolveGeometry?: GeometryResolver;
        /** Gives each feature a `dashes` object, as the line bucket expects. */
        hasDashes?: boolean;
        sortKey?: (bucketFeature: BucketFeature) => number | undefined;
        features?: VectorTileFeatureLike[];
    } = {},
): BucketFeature[] {
    const resolveGeometry = options.resolveGeometry ?? loadGeometryOrEmpty;
    const bucketFeatures: BucketFeature[] = [];

    for (let i = 0; i < selection.limit; i++) {
        const index = selection.getIndex(i);
        const feature = sourceLayer.feature(index);
        if (options.features) options.features[index] = feature;
        const bucketFeature: BucketFeature = {
            id: featureIndex.getId(feature, sourceLayer.name),
            properties: feature.properties,
            type: feature.type,
            index,
            sourceLayerIndex,
            geometry: resolveGeometry(feature, index),
            patterns: {},
            dashes: options.hasDashes ? {} : undefined,
        };
        if (options.sortKey) bucketFeature.sortKey = options.sortKey(bucketFeature);
        bucketFeatures.push(bucketFeature);
    }

    return bucketFeatures;
}
