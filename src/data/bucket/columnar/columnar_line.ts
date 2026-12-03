import {SINGLE_PART_GEOMETRY_TYPE} from '@maplibre/mlt';
import {GEOJSONVT_CLIP_END, GEOJSONVT_CLIP_START} from '@maplibre/geojson-vt';
import {warnOnce} from '../../../util/util.ts';
import {isPreTessellated, storesTrianglesOnly} from '../../../source/vector_tile_mlt.ts';
import {selectColumnarFeatures, materializeSelectedFeatures} from './columnar_populate.ts';
import {intersectSelectionVectors, unionSelectionVectors} from './filter/selection/selection_vector_utils.ts';

import type {FeatureTable, SelectionVector} from '@maplibre/mlt';
import type {FilterSpecification} from '@maplibre/maplibre-gl-style-spec';
import type {VectorTileFeatureLike} from '@maplibre/vt-pbf';
import type {CanonicalTileID} from '../../../tile/tile_id.ts';
import type {PopulateParameters} from '../../bucket.ts';
import type {LineBucket} from '../line_bucket.ts';
import type {MLTVectorTileLayer} from '../../../source/vector_tile_mlt.ts';

/** The LineString and Polygon features of each geometry vector, shared by the line layers of a source layer. */
const lineGeometrySelections = new WeakMap<FeatureTable['geometryVector'], SelectionVector>();

/**
 * Populates a line bucket from an MLT layer: the LineString and Polygon features the filter selects are
 * selected on the columns and written by the bucket's `addBucketFeatures()`.
 */
export function populateColumnarLine(bucket: LineBucket, sourceLayer: MLTVectorTileLayer, options: PopulateParameters, canonical: CanonicalTileID): void {
    const {featureTable} = sourceLayer;
    const layer = bucket.layers[0];

    const geometryVector = featureTable.geometryVector;
    if (storesTrianglesOnly(geometryVector)) {
        warnOnce(`Line layer "${layer.id}" reads a pre-tessellated source layer that stores only triangles, which holds no line for it to draw, so the layer is skipped.`);
        return;
    }

    bucket.hasLineClipColumns = !!featureTable.getPropertyVector(GEOJSONVT_CLIP_START) && !!featureTable.getPropertyVector(GEOJSONVT_CLIP_END);
    const lineSortKey = layer.layout.get('line-sort-key');
    const selection = selectLineFeatures(featureTable, layer.filter, bucket.zoom);
    const sourceFeatures: VectorTileFeatureLike[] = [];
    const bucketFeatures = materializeSelectedFeatures(sourceLayer, selection, bucket.sourceLayerIndex, options.featureIndex, {
        features: sourceFeatures,
        hasDashes: true,
        sortKey: lineSortKey.isConstant() ? undefined : (bucketFeature) => lineSortKey.evaluate(bucketFeature, {}, canonical),
    });

    bucket.addBucketFeatures(bucketFeatures, index => sourceFeatures[index], options, canonical);
}

/** The features of `featureTable` that `filter` selects and that are a LineString or a Polygon. */
function selectLineFeatures(featureTable: FeatureTable, filter: FilterSpecification | undefined, zoom: number): SelectionVector {
    const filterSelection = selectColumnarFeatures(featureTable, filter, zoom);
    const geometryVector = featureTable.geometryVector;
    if (!geometryVector) {
        throw new Error('Columnar bucket needs geometry, but the feature table has no geometry column.');
    }
    if (isPreTessellated(geometryVector)) return filterSelection;

    let lineGeometries = lineGeometrySelections.get(geometryVector);
    if (!lineGeometries) {
        lineGeometries = unionSelectionVectors([
            geometryVector.filter(SINGLE_PART_GEOMETRY_TYPE.LINESTRING),
            geometryVector.filter(SINGLE_PART_GEOMETRY_TYPE.POLYGON),
        ], featureTable.numFeatures);
        lineGeometrySelections.set(geometryVector, lineGeometries);
    }
    return intersectSelectionVectors(filterSelection, lineGeometries);
}
