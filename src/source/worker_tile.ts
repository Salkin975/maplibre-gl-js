import {FeatureIndex} from '../data/feature_index.ts';
import {CollisionBoxArray} from '../data/array_types.g.ts';
import {DictionaryCoder} from '../util/dictionary_coder.ts';
import {warnOnce, mapObject} from '../util/util.ts';
import {ImageAtlas} from '../render/image_atlas.ts';
import {GlyphAtlas} from '../render/glyph_atlas.ts';
import {EvaluationParameters} from '../style/evaluation_parameters.ts';
import {OverscaledTileID} from '../tile/tile_id.ts';
import {type GetDashesResponse, MessageType, type GetImagesResponse} from '../util/actor_messages.ts';
import {filterFeatureTable} from '@maplibre/mlt';
import {isMLTVectorTileLayer, MLTVectorTile, storesTrianglesOnly, type MLTVectorTileLayer} from './vector_tile_mlt.ts';

import type {Bucket, IndexedFeature, PopulateParameters} from '../data/bucket.ts';
import type {IActor} from '../util/actor.ts';
import type {StyleLayer} from '../style/style_layer.ts';
import type {StyleLayerIndex} from '../style/style_layer_index.ts';
import type {GlyphMap} from '../style/style_glyph.ts';
import type {
    WorkerTileParameters,
    WorkerTileResult,
} from './worker_source.ts';
import type {PromoteIdSpecification} from '@maplibre/maplibre-gl-style-spec';
import type {VectorTileLayerLike, VectorTileLike} from '@maplibre/vt-pbf';
import type {SubdivisionGranularitySetting} from '../render/subdivision_granularity_settings.ts';
export class WorkerTile {
    tileID: OverscaledTileID;
    uid: string | number;
    zoom: number;
    pixelRatio: number;
    tileSize: number;
    source: string;
    promoteId: PromoteIdSpecification;
    overscaling: number;
    showCollisionBoxes: boolean;
    collectResourceTiming: boolean;
    returnDependencies: boolean;

    data: VectorTileLike;
    collisionBoxArray: CollisionBoxArray;

    abort: AbortController;
    vectorTile: VectorTileLike;
    /**
     * The etag of the response this tile was loaded from. A reload has no new response, so it is returned again
     * to keep the main thread's tile etag intact for the next expiry refresh.
     */
    etag?: string;
    inFlightDependencies: AbortController[];

    constructor(params: WorkerTileParameters) {
        this.tileID = new OverscaledTileID(params.tileID.overscaledZ, params.tileID.wrap, params.tileID.canonical.z, params.tileID.canonical.x, params.tileID.canonical.y);
        this.uid = params.uid;
        this.zoom = params.zoom;
        this.pixelRatio = params.pixelRatio;
        this.tileSize = params.tileSize;
        this.source = params.source;
        this.overscaling = this.tileID.overscaleFactor();
        this.showCollisionBoxes = params.showCollisionBoxes;
        this.collectResourceTiming = !!params.collectResourceTiming;
        this.returnDependencies = !!params.returnDependencies;
        this.promoteId = params.promoteId;
        this.inFlightDependencies = [];
    }

    /**
     * Builds the buckets and the feature index of the tile `data` holds, and fetches the glyphs, images
     * and dashes the buckets depend on.
     *
     * A columnar bucket is given the MLT layer whose columns it reads, and every other bucket a row
     * list, also for an MLT layer, see {@link Bucket.isColumnar}.
     *
     * A source layer that only a columnar bucket can draw, see {@link holdsTrianglesOnly}, gets no other
     * bucket: every style layer over it that no columnar bucket draws is skipped, with one warning per
     * layer. These are the layers whose filter cannot be planned over the columns, checked with
     * {@link canPlanFilter} before their bucket is created, and every circle, heatmap and fill-extrusion
     * layer. `populateColumnarLine()` skips a line layer over such a source layer as well, since its
     * triangles hold no line to draw.
     *
     * Once the buckets are complete, an MLT tile's decoded columns are released: the tile stays in the
     * worker for `reloadTile()`, which decodes again what it reads.
     */
    async parse(data: VectorTileLike, layerIndex: StyleLayerIndex, availableImages: string[], actor: IActor, subdivisionGranularity: SubdivisionGranularitySetting): Promise<WorkerTileResult> {
        this.data = data;

        this.collisionBoxArray = new CollisionBoxArray();
        const sourceLayerCoder = new DictionaryCoder(Object.keys(data.layers).sort());

        const featureIndex = new FeatureIndex(this.tileID, this.promoteId);
        featureIndex.bucketLayerIDs = [];

        const buckets: {[_: string]: Bucket} = {};

        const options: PopulateParameters = {
            featureIndex,
            iconDependencies: {},
            patternDependencies: {},
            glyphDependencies: {},
            dashDependencies: {},
            availableImages,
            subdivisionGranularity
        };

        const layerFamilies = layerIndex.familiesBySource[this.source];
        for (const sourceLayerId in layerFamilies) {
            const sourceLayer = data.layers[sourceLayerId];
            if (!sourceLayer) {
                continue;
            }

            if (sourceLayer.version === 1) {
                warnOnce(`Vector tile source "${this.source}" layer "${sourceLayerId}" ` +
                    'does not use vector tile spec v2 and therefore may have some rendering errors.');
            }

            const sourceLayerIndex = sourceLayerCoder.encode(sourceLayerId);
            const mltLayer = isMLTVectorTileLayer(sourceLayer) ? sourceLayer : undefined;
            const features = mltLayer ? [] : indexFeatures(sourceLayer, sourceLayerId, sourceLayerIndex, featureIndex);
            let mltRows: IndexedFeature[] | undefined;
            const trianglesOnly = mltLayer !== undefined && holdsTrianglesOnly(mltLayer);

            for (const family of layerFamilies[sourceLayerId]) {
                const layer = family[0];

                if (layer.source !== this.source) {
                    warnOnce(`layer.source = ${layer.source} does not equal this.source = ${this.source}`);
                }
                if (layer.isHidden(this.zoom, true)) continue;
                recalculateLayers(family, this.zoom, availableImages);

                const bucket = trianglesOnly && !canPlanFilter(mltLayer, layer, this.zoom) ? undefined : layer.createBucket({
                    encoding: mltLayer ? 'mlt' : 'mvt',
                    index: featureIndex.bucketLayerIDs.length,
                    layers: family,
                    zoom: this.zoom,
                    pixelRatio: this.pixelRatio,
                    overscaling: this.overscaling,
                    collisionBoxArray: this.collisionBoxArray,
                    sourceLayerIndex,
                    sourceID: this.source
                });
                if (!bucket || (trianglesOnly && !bucket.isColumnar)) {
                    warnOnce(`Layer "${layer.id}" reads a pre-tessellated source layer that stores only triangles and cannot be drawn from its columns, so the layer is skipped.`);
                    continue;
                }
                buckets[layer.id] = bucket;

                let populateFeatures: IndexedFeature[] | MLTVectorTileLayer = features;
                if (mltLayer) {
                    populateFeatures = bucket.isColumnar ?
                        mltLayer :
                        (mltRows ??= mltLayer.indexedFeatures((feature) => featureIndex.getId(feature, sourceLayerId), sourceLayerIndex));
                }
                bucket.populate(populateFeatures, options, this.tileID.canonical);
                featureIndex.bucketLayerIDs.push(family.map((l) => l.id));
            }
        }

        const stacks = mapObject(options.glyphDependencies, variants => mapObject(variants, glyphs => Object.keys(glyphs)));

        for (const request of this.inFlightDependencies) {
            request?.abort();
        }
        this.inFlightDependencies = [];

        let getGlyphsPromise = Promise.resolve<GlyphMap>({});
        if (Object.keys(stacks).length) {
            const abortController = new AbortController();
            this.inFlightDependencies.push(abortController);
            getGlyphsPromise = actor.sendAsync({type: MessageType.getGlyphs, data: {stacks, source: this.source, tileID: this.tileID, type: 'glyphs'}}, abortController);
        }

        const icons = Object.keys(options.iconDependencies);
        let getIconsPromise = Promise.resolve<GetImagesResponse>({});
        if (icons.length) {
            const abortController = new AbortController();
            this.inFlightDependencies.push(abortController);
            getIconsPromise = actor.sendAsync({type: MessageType.getImages, data: {icons, source: this.source, tileID: this.tileID, type: 'icons'}}, abortController);
        }

        const patterns = Object.keys(options.patternDependencies);
        let getPatternsPromise = Promise.resolve<GetImagesResponse>({});
        if (patterns.length) {
            const abortController = new AbortController();
            this.inFlightDependencies.push(abortController);
            getPatternsPromise = actor.sendAsync({type: MessageType.getImages, data: {icons: patterns, source: this.source, tileID: this.tileID, type: 'patterns'}}, abortController);
        }

        const dashes = options.dashDependencies;
        let getDashesPromise = Promise.resolve<GetDashesResponse>({} as GetDashesResponse);
        if (Object.keys(dashes).length) {
            const abortController = new AbortController();
            this.inFlightDependencies.push(abortController);
            getDashesPromise = actor.sendAsync({type: MessageType.getDashes, data: {dashes}}, abortController);
        }

        const [glyphMap, iconMap, patternMap, dashPositions] = await Promise.all([getGlyphsPromise, getIconsPromise, getPatternsPromise, getDashesPromise]);

        const glyphAtlas = new GlyphAtlas(glyphMap);
        const imageAtlas = new ImageAtlas(iconMap, patternMap);

        for (const key in buckets) {
            const bucket = buckets[key];
            if (!bucket.hasDependencies) continue;

            recalculateLayers(bucket.layers, this.zoom, availableImages);
            bucket.addFeatures({
                options,
                canonical: this.tileID.canonical,
                glyphMap,
                glyphPositions: glyphAtlas.positions,
                iconMap,
                iconPositions: imageAtlas.iconPositions,
                patternMap,
                patternPositions: imageAtlas.patternPositions,
                dashPositions,
                showCollisionBoxes: this.showCollisionBoxes
            });
        }

        if (data instanceof MLTVectorTile) data.releaseDecodedColumns();

        return {
            buckets: Object.values(buckets).filter(b => !b.isEmpty()),
            featureIndex,
            collisionBoxArray: this.collisionBoxArray,
            glyphAtlasImage: glyphAtlas.image,
            imageAtlas,
            dashPositions,
            // Only used for benchmarking:
            glyphMap: this.returnDependencies ? glyphMap : null,
            iconMap: this.returnDependencies ? iconMap : null,
            glyphPositions: this.returnDependencies ? glyphAtlas.positions : null
        };
    }
}

/**
 * Returns the row list a row-based bucket of `sourceLayer`, a layer without a feature table, is
 * populated from.
 */
function indexFeatures(sourceLayer: VectorTileLayerLike, sourceLayerId: string, sourceLayerIndex: number, featureIndex: FeatureIndex): IndexedFeature[] {
    const features: IndexedFeature[] = [];
    for (let index = 0; index < sourceLayer.length; index++) {
        const feature = sourceLayer.feature(index);
        const id = featureIndex.getId(feature, sourceLayerId);
        features.push({feature, id, index, sourceLayerIndex});
    }
    return features;
}

/**
 * Tells whether `mltLayer` is pre-tessellated and stores its triangles without rings, so that only a
 * columnar bucket can draw it. The row view of such a layer has no rings to give, only the tile's
 * triangles, each as a ring of its own: a line layer drawn from the rows outlines every triangle, and
 * a fill layer every triangle's edges.
 */
function holdsTrianglesOnly(mltLayer: MLTVectorTileLayer): boolean {
    return storesTrianglesOnly(mltLayer.featureTable.geometryVector);
}

/**
 * Tells whether the filter of `layer` can be planned over the columns of `mltLayer` at `zoom`. Unlike
 * the bucket constructor's check, it logs no warning when the filter cannot be planned. When it can,
 * the filter is run over the columns once.
 */
function canPlanFilter(mltLayer: MLTVectorTileLayer, layer: StyleLayer, zoom: number): boolean {
    return filterFeatureTable(mltLayer.featureTable, layer.filter, zoom) !== undefined;
}

function recalculateLayers(layers: readonly StyleLayer[], zoom: number, availableImages: string[]) {
    // Layers are shared and may have been used by a WorkerTile with a different zoom.
    const parameters = new EvaluationParameters(zoom);
    for (const layer of layers) {
        layer.recalculate(parameters, availableImages);
    }
}
