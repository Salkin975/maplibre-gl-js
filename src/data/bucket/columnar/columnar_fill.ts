import {GeometryVector} from '@maplibre/mlt';
import {VectorTileFeature} from '@mapbox/vector-tile';
import {warnOnce} from '../../../util/util.ts';
import {selectColumnarFeatures, materializeSelectedFeatures, loadGeometryOrEmpty} from './columnar_populate.ts';
import {writeTessellatedFill, reserveTessellatedFill, buildTessellatedBoundingBox, extentScale, canWriteEarcutFill, writeEarcutFill, reserveEarcutFill, buildRingBoundingBoxes, needsSubdivision} from './columnar_mesh_arrays.ts';
import {hasRingTopology, isPreTessellated} from '../../../source/vector_tile_mlt.ts';

import type Point from '@mapbox/point-geometry';
import type {GpuVector} from '@maplibre/mlt';
import type {VectorTileFeatureLike} from '@maplibre/vt-pbf';
import type {MLTVectorTileLayer} from '../../../source/vector_tile_mlt.ts';
import type {CanonicalTileID} from '../../../tile/tile_id.ts';
import type {PopulateParameters} from '../../bucket.ts';
import type {FillBucket} from '../fill_bucket.ts';
import type {FillMeshTarget} from './columnar_mesh_arrays.ts';

/**
 * The geometry column a fill bucket writes polygons from, and the scale to the internal extent. A bucket
 * has to drop it before it is sent to the main thread, which cannot receive it.
 */
export type TileFillGeometry = {
    geometryVector: GpuVector | GeometryVector;
    scale: number;
};

/**
 * Populates a fill bucket from an MLT layer: the features are selected on the columns and polygons are
 * written from the vertex buffer, from the tile's mesh when it is pre-tessellated, otherwise through
 * earcut. A tile that needs subdivision, and a line or point, go through the bucket's rings.
 *
 * `bucket.tileGeometry` is set while features are written, and until `addFeatures()` when the bucket
 * waits for its patterns.
 */
export function populateColumnarFill(bucket: FillBucket, sourceLayer: MLTVectorTileLayer, options: PopulateParameters, canonical: CanonicalTileID): void {
    const {featureTable} = sourceLayer;
    const layer = bucket.layers[0];

    const geometryVector = featureTable.geometryVector;
    const granularity = options.subdivisionGranularity.fill.getGranularityForZoomLevel(canonical.z);
    const usesTileMesh = isPreTessellated(geometryVector) && !needsSubdivision(canonical, granularity);
    if (usesTileMesh && !hasRingTopology(geometryVector)) {
        warnOnce(`Fill layer "${layer.id}" is pre-tessellated without ring topology, so it draws no outline and "fill-outline-color" has no effect on it.`);
    }
    const isEarcut = geometryVector instanceof GeometryVector && canWriteEarcutFill(geometryVector, canonical, granularity);
    const tileGeometry: TileFillGeometry | undefined = usesTileMesh || isEarcut ? {geometryVector, scale: extentScale(featureTable.extent)} : undefined;
    bucket.tileGeometry = tileGeometry;

    const fillSortKey = layer.layout.get('fill-sort-key');
    const selection = selectColumnarFeatures(featureTable, layer.filter, bucket.zoom);
    const sourceFeatures: VectorTileFeatureLike[] = [];
    const bucketFeatures = materializeSelectedFeatures(sourceLayer, selection, bucket.sourceLayerIndex, options.featureIndex, {
        features: sourceFeatures,
        resolveGeometry: (feature, index) => indexedGeometry(tileGeometry, feature, index),
        sortKey: fillSortKey.isConstant()
            ? undefined
            : (bucketFeature) => fillSortKey.evaluate(bucketFeature, {}, canonical, options.availableImages),
    });

    if (usesTileMesh) reserveTessellatedFill(bucket, geometryVector, bucketFeatures);
    else if (isEarcut) reserveEarcutFill(bucket, geometryVector, bucketFeatures.filter(isPolygon));
    bucket.addBucketFeatures(bucketFeatures, index => sourceFeatures[index], options, canonical);
    if (!bucket.hasDependencies) bucket.tileGeometry = undefined;
}

/** Writes the triangles and outline of polygon `index` from the tile's geometry into `target`. */
export function writeFillFromTile(target: FillMeshTarget, tileGeometry: TileFillGeometry, index: number): void {
    const {geometryVector, scale} = tileGeometry;
    if (isPreTessellated(geometryVector)) writeTessellatedFill(target, geometryVector, index, scale);
    else writeEarcutFill(target, geometryVector, index, scale);
}

/** Whether a feature is a polygon. */
export function isPolygon(feature: {type: VectorTileFeatureLike['type']}): boolean {
    return VectorTileFeature.types[feature.type] === 'Polygon';
}

/** The geometry a feature is indexed with: its bounding boxes when written from the tile's geometry, else its rings. */
function indexedGeometry(tileGeometry: TileFillGeometry | undefined, feature: VectorTileFeatureLike, index: number): Point[][] {
    if (!tileGeometry || !isPolygon(feature)) return loadGeometryOrEmpty(feature);

    const {geometryVector, scale} = tileGeometry;
    return isPreTessellated(geometryVector) ?
        buildTessellatedBoundingBox(geometryVector, index, scale) :
        buildRingBoundingBoxes(geometryVector, index, scale);
}
