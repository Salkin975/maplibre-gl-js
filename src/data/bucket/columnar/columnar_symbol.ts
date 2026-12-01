import {toEvaluationFeature} from '../../evaluation_feature.ts';
import {selectColumnarFeatures} from './columnar_populate.ts';

import type {CanonicalTileID} from '../../../tile/tile_id.ts';
import type {PopulateParameters} from '../../bucket.ts';
import type {SymbolBucket} from '../symbol_bucket.ts';
import type {MLTVectorTileLayer} from '../../../source/vector_tile_mlt.ts';

/**
 * Populates a symbol bucket from an MLT layer: the features are selected on the columns and written by
 * the bucket's `addSymbolFeature()` and `finishSymbolFeatures()`.
 */
export function populateColumnarSymbol(bucket: SymbolBucket, sourceLayer: MLTVectorTileLayer, options: PopulateParameters, canonical: CanonicalTileID): void {
    const layer = bucket.layers[0];
    const hasText = bucket.layoutHasText();
    const hasIcon = bucket.layoutHasIcon();

    bucket.features = [];
    if (!hasText && !hasIcon) return;

    const needGeometry = layer._featureFilter.needGeometry;
    const selection = selectColumnarFeatures(sourceLayer.featureTable, layer.filter, bucket.zoom);
    for (let i = 0; i < selection.limit; i++) {
        const index = selection.getIndex(i);
        const feature = sourceLayer.feature(index);
        const evaluationFeature = toEvaluationFeature(feature, needGeometry);
        const id = options.featureIndex.getId(feature, sourceLayer.name);
        bucket.addSymbolFeature({feature, id, index, sourceLayerIndex: bucket.sourceLayerIndex}, evaluationFeature, hasText, hasIcon, options, canonical);
    }

    bucket.finishSymbolFeatures();
}
