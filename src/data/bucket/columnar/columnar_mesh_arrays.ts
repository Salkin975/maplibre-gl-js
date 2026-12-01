import Point from '@mapbox/point-geometry';
import earcut from 'earcut';
import {clamp, warnOnce} from '../../../util/util.ts';
import {EXTENT} from '../../extent.ts';
import {MAX_COORDINATE, MIN_COORDINATE} from '../../load_geometry.ts';
import {EARCUT_MAX_RINGS} from '../earcut_max_rings.ts';
import {SegmentVector} from '../../segment.ts';
import {tessellatedVertexBase} from '../../../source/vector_tile_mlt.ts';
import {triangleCrossProduct} from './triangle_winding.ts';
import {fixWindingOrder} from '../../../render/subdivision.ts';
import {fillLargeMeshArrays} from '../../../render/fill_large_mesh_arrays.ts';

import type {GeometryVector, GpuVector} from '@maplibre/mlt';
import type {CanonicalTileID} from '../../../tile/tile_id.ts';
import type {FillLayoutArray, LineIndexArray, TriangleIndexArray} from '../../array_types.g.ts';

/** The ring, part and geometry offsets of a layer. */
type Topology = NonNullable<GpuVector['topologyVector']>;

/** The arrays and segments a fill bucket writes a feature's triangles and outline into. */
export type FillMeshTarget = {
    layoutVertexArray: FillLayoutArray;
    indexArray: TriangleIndexArray;
    indexArray2: LineIndexArray;
    segments: SegmentVector;
    segments2: SegmentVector;
};

/** A fill polygon's triangles and outline edges, in the shape `fillLargeMeshArrays()` consumes. */
type FillMesh = {
    /** x and y of each vertex, scaled to the internal `EXTENT`. */
    flattenedVertices: number[];
    triangleIndices: number[];
    /** One list of outline edges per ring. */
    lineIndexLists: number[][];
};

/** Takes the outline edges {@link appendRingOutline} writes, as a `LineIndexArray` does. */
type OutlineEdges = {
    emplaceBack(from: number, to: number): unknown;
};

/** The rings of a polygon feature, scaled the way `loadGeometry()` scales them. */
type ScaledRings = {
    /** x and y of each vertex of all rings, each ring closed by repeating its first vertex. */
    coordinates: number[];
    /** The first vertex of each ring, followed by the number of vertices. */
    ringStarts: number[];
};

/** The factor that carries a coordinate of a layer with the given extent into the internal `EXTENT`. */
export function extentScale(extent: number): number {
    return EXTENT / extent;
}

/** Writes the outline edges of the ring `[start, end)`, with one back to the first vertex when `closeRing` is set. */
function appendRingOutline(edges: OutlineEdges, start: number, end: number, closeRing: boolean): void {
    for (let vertex = start + 1; vertex < end; vertex++) edges.emplaceBack(vertex - 1, vertex);
    if (closeRing) edges.emplaceBack(end - 1, start);
}

/** Collects the edges of one ring into `line`, a ring's list in {@link FillMesh.lineIndexLists}. */
function lineIndexList(line: number[]): OutlineEdges {
    return {emplaceBack: (from, to) => line.push(from, to)};
}

/** Scales one coordinate and clamps it, matching `loadGeometry()`'s per-point transform. */
function scaleCoordinate(value: number, scale: number): number {
    return clamp(Math.round(value * scale), MIN_COORDINATE, MAX_COORDINATE);
}

/**
 * Appends the vertices `[start, end)` of `vertexBuffer` to `layoutVertexArray`, each coordinate as
 * {@link scaleCoordinate} scales it. An integer scale skips the rounding.
 */
function appendScaledVertices(layoutVertexArray: FillLayoutArray, vertexBuffer: Int32Array | Uint32Array, start: number, end: number, scale: number): void {
    if (!Number.isInteger(scale)) {
        for (let v = start; v < end; v += 2) {
            layoutVertexArray.emplaceBack(scaleCoordinate(vertexBuffer[v], scale), scaleCoordinate(vertexBuffer[v + 1], scale));
        }
        return;
    }

    for (let v = start; v < end; v += 2) {
        const x = vertexBuffer[v] * scale;
        const y = vertexBuffer[v + 1] * scale;
        layoutVertexArray.emplaceBack(
            x > MAX_COORDINATE ? MAX_COORDINATE : x < MIN_COORDINATE ? MIN_COORDINATE : x,
            y > MAX_COORDINATE ? MAX_COORDINATE : y < MIN_COORDINATE ? MIN_COORDINATE : y);
    }
}

/**
 * Where a feature of a pre-tessellated layer lies in the layer's buffers. Its triangle indices count from
 * `vertexBase`. A layer without ring topology has an empty ring range.
 */
type TessellatedFeature = {
    /** The feature's first vertex in `vertexBuffer`. */
    vertexBase: number;
    numVertices: number;
    /** The range of the feature's triangle indices in `indexBuffer`. */
    triangleStart: number;
    triangleEnd: number;
    /** The range of the feature's rings in `ringOffsets`. */
    firstRing: number;
    endRing: number;
};

/** Finds feature `index` of a pre-tessellated layer in the layer's buffers. */
function locateTessellatedFeature(geometryVector: GpuVector, index: number): TessellatedFeature {
    const {triangleOffsets, topologyVector} = geometryVector;
    const ringOffsets = topologyVector?.ringOffsets;
    const triangleStart = triangleOffsets[index] * 3;
    const triangleEnd = triangleOffsets[index + 1] * 3;
    if (!ringOffsets) {
        const vertexBase = tessellatedVertexBase(geometryVector, index);
        const numVertices = tessellatedVertexBase(geometryVector, index + 1) - vertexBase;
        return {vertexBase, numVertices, triangleStart, triangleEnd, firstRing: 0, endRing: 0};
    }

    const firstRing = firstRingOf(topologyVector, index);
    const endRing = endRingOf(topologyVector, index);
    const vertexBase = ringOffsets[firstRing];
    const numVertices = ringOffsets[endRing] - vertexBase;
    return {vertexBase, numVertices, triangleStart, triangleEnd, firstRing, endRing};
}

/**
 * Builds the mesh of feature `index` of a pre-tessellated layer, with its triangles in the winding
 * `fixWindingOrder()` gives them. A layer without ring topology yields no outline.
 */
export function buildTessellatedFillMesh(geometryVector: GpuVector, index: number, scale: number): FillMesh {
    const {indexBuffer, vertexBuffer, topologyVector} = geometryVector;
    const {vertexBase, numVertices, triangleStart, triangleEnd, firstRing, endRing} = locateTessellatedFeature(geometryVector, index);

    const flattenedVertices: number[] = [];
    for (let v = vertexBase * 2; v < (vertexBase + numVertices) * 2; v++) {
        flattenedVertices.push(scaleCoordinate(vertexBuffer[v], scale));
    }
    const triangleIndices = fixWindingOrder(flattenedVertices, Array.from(indexBuffer.subarray(triangleStart, triangleEnd)));

    const lineIndexLists: number[][] = [];
    for (let ring = firstRing; ring < endRing; ring++) {
        const start = topologyVector.ringOffsets[ring] - vertexBase;
        const end = topologyVector.ringOffsets[ring + 1] - vertexBase;
        const line: number[] = [];
        appendRingOutline(lineIndexList(line), start, end, true);
        lineIndexLists.push(line);
    }

    return {flattenedVertices, triangleIndices, lineIndexLists};
}

/** Writes `mesh` into the arrays of a fill bucket, split over as many segments as its vertices need. */
function writeMesh(target: FillMeshTarget, mesh: FillMesh): void {
    fillLargeMeshArrays(
        (x, y) => target.layoutVertexArray.emplaceBack(x, y),
        target.segments,
        target.layoutVertexArray,
        target.indexArray,
        mesh.flattenedVertices,
        mesh.triangleIndices,
        target.segments2,
        target.indexArray2,
        mesh.lineIndexLists,
    );
}

/** The index of the first ring of feature `index`. */
function firstRingOf(topology: Topology | undefined, index: number): number {
    const part = topology?.geometryOffsets?.[index] ?? index;
    return topology?.partOffsets?.[part] ?? part;
}

/** The index one past the last ring of feature `index`. */
function endRingOf(topology: Topology | undefined, index: number): number {
    const part = topology?.geometryOffsets?.[index + 1] ?? index + 1;
    return topology?.partOffsets?.[part] ?? part;
}

/**
 * Writes feature `index` of a pre-tessellated layer into the arrays of a fill bucket, drawing what
 * {@link buildTessellatedFillMesh} and `fillLargeMeshArrays()` draw. A feature too large for one segment
 * goes through those two.
 */
export function writeTessellatedFill(target: FillMeshTarget, geometryVector: GpuVector, index: number, scale: number): void {
    const {indexBuffer, vertexBuffer, topologyVector} = geometryVector;
    const {vertexBase, numVertices, triangleStart, triangleEnd, firstRing, endRing} = locateTessellatedFeature(geometryVector, index);
    if (numVertices === 0) return;

    if (numVertices >= SegmentVector.MAX_VERTEX_ARRAY_LENGTH) {
        writeMesh(target, buildTessellatedFillMesh(geometryVector, index, scale));
        return;
    }

    const ringOffsets = topologyVector?.ringOffsets;
    const {layoutVertexArray, indexArray, indexArray2} = target;
    const triangleSegment = target.segments.prepareSegment(numVertices, layoutVertexArray, indexArray);
    const triangleBase = triangleSegment.vertexLength;
    for (let i = triangleStart; i < triangleEnd; i += 3) {
        const a = indexBuffer[i], b = indexBuffer[i + 1], c = indexBuffer[i + 2];
        const clockwise = triangleCrossProduct(vertexBuffer, vertexBase + a, vertexBase + b, vertexBase + c) > 0;
        indexArray.emplaceBack(triangleBase + a, triangleBase + (clockwise ? c : b), triangleBase + (clockwise ? b : c));
    }
    triangleSegment.vertexLength += numVertices;
    triangleSegment.primitiveLength += (triangleEnd - triangleStart) / 3;

    const lineSegment = target.segments2.prepareSegment(numVertices, layoutVertexArray, indexArray2);
    const lineBase = lineSegment.vertexLength;
    lineSegment.vertexLength += numVertices;

    appendScaledVertices(layoutVertexArray, vertexBuffer, vertexBase * 2, (vertexBase + numVertices) * 2, scale);

    for (let ring = firstRing; ring < endRing; ring++) {
        const start = lineBase + ringOffsets[ring] - vertexBase;
        const end = lineBase + ringOffsets[ring + 1] - vertexBase;
        appendRingOutline(indexArray2, start, end, true);
        lineSegment.primitiveLength += end - start;
    }
}

/**
 * Reserves room in the arrays of a fill bucket for `features` of a pre-tessellated layer, counted from
 * the triangle and ring offsets. Without ring topology only the triangle indices are reserved.
 */
export function reserveTessellatedFill(target: FillMeshTarget, geometryVector: GpuVector, features: ReadonlyArray<{index: number}>): void {
    const {triangleOffsets, topologyVector} = geometryVector;
    const ringOffsets = topologyVector?.ringOffsets;
    let triangles = 0;
    let vertices = 0;
    for (const {index} of features) {
        triangles += triangleOffsets[index + 1] - triangleOffsets[index];
        if (ringOffsets) vertices += ringOffsets[endRingOf(topologyVector, index)] - ringOffsets[firstRingOf(topologyVector, index)];
    }
    target.indexArray.reserve(target.indexArray.length + triangles);
    if (!ringOffsets) return;

    target.layoutVertexArray.reserve(target.layoutVertexArray.length + vertices);
    target.indexArray2.reserve(target.indexArray2.length + vertices);
}

/**
 * Reserves room in the arrays of a fill bucket for the polygons `features` that {@link writeEarcutFill}
 * writes, counted from the ring offsets, with one triangle per vertex as the estimate.
 */
export function reserveEarcutFill(target: FillMeshTarget, geometryVector: GeometryVector, features: ReadonlyArray<{index: number}>): void {
    const {topologyVector} = geometryVector;
    const ringOffsets = topologyVector.ringOffsets;
    let vertices = 0;
    let rings = 0;
    for (const {index} of features) {
        const firstRing = firstRingOf(topologyVector, index);
        const endRing = endRingOf(topologyVector, index);
        vertices += ringOffsets[endRing] - ringOffsets[firstRing];
        rings += endRing - firstRing;
    }
    target.layoutVertexArray.reserve(target.layoutVertexArray.length + vertices + rings);
    target.indexArray.reserve(target.indexArray.length + vertices + rings);
    target.indexArray2.reserve(target.indexArray2.length + vertices);
}

/**
 * Whether `subdividePolygon()` changes the polygons of tile `canonical`: at a granularity of 2 or more,
 * and on the north or south edge of the world, which it extends to the poles.
 */
export function needsSubdivision(canonical: CanonicalTileID, granularity: number): boolean {
    return granularity >= 2 || canonical.y === 0 || canonical.y === (1 << canonical.z) - 1;
}

/** Whether {@link writeEarcutFill} can write the polygons of `geometryVector`: x and y pairs with ring offsets, no subdivision. */
export function canWriteEarcutFill(geometryVector: GeometryVector, canonical: CanonicalTileID, granularity: number): boolean {
    const {partOffsets, ringOffsets} = geometryVector.topologyVector;
    const isMortonEncoded = !!geometryVector.vertexOffsets && !!geometryVector.mortonSettings;
    return !needsSubdivision(canonical, granularity) && !!partOffsets && !!ringOffsets && !isMortonEncoded;
}

/**
 * Triangulates polygon feature `index` with earcut and writes it into the arrays of a fill bucket, with the
 * triangles and outline `FillBucket.addFeature()` gives it without subdivision.
 */
export function writeEarcutFill(target: FillMeshTarget, geometryVector: GeometryVector, index: number, scale: number): void {
    const rings = readScaledRings(geometryVector, index, scale);
    for (const polygon of classifyRingRanges(rings)) {
        writeMesh(target, buildEarcutMesh(rings, polygon));
    }
}

/** Reads the rings of polygon feature `index`, scaled and clamped as `loadGeometry()` does. */
function readScaledRings(geometryVector: GeometryVector, index: number, scale: number): ScaledRings {
    const {vertexBuffer, vertexOffsets, topologyVector} = geometryVector;
    const ringOffsets = topologyVector.ringOffsets;
    const coordinates: number[] = [];
    const ringStarts: number[] = [];

    const endRing = endRingOf(topologyVector, index);
    for (let ring = firstRingOf(topologyVector, index); ring < endRing; ring++) {
        const start = ringOffsets[ring];
        const end = ringOffsets[ring + 1];
        ringStarts.push(coordinates.length / 2);
        if (end === start) continue;

        const first = coordinates.length;
        for (let vertex = start; vertex < end; vertex++) {
            const offset = (vertexOffsets ? vertexOffsets[vertex] : vertex) * 2;
            coordinates.push(scaleCheckedCoordinate(vertexBuffer[offset], scale), scaleCheckedCoordinate(vertexBuffer[offset + 1], scale));
        }
        coordinates.push(coordinates[first], coordinates[first + 1]);
    }
    ringStarts.push(coordinates.length / 2);
    return {coordinates, ringStarts};
}

/** {@link scaleCoordinate}, warning like `loadGeometry()` when the coordinate had to be clamped by more than a unit. */
function scaleCheckedCoordinate(value: number, scale: number): number {
    const scaled = Math.round(value * scale);
    if (scaled < MIN_COORDINATE || scaled > MAX_COORDINATE + 1) {
        warnOnce('Geometry exceeds allowed extent, reduce your vector tile buffer size');
    }
    return clamp(scaled, MIN_COORDINATE, MAX_COORDINATE);
}

/**
 * Groups the rings into polygons by index, as `classifyRings()` groups rings of points: a ring that winds
 * like the first one begins a polygon and every other ring is a hole of the polygon before it. Rings
 * without area are left out unless there is only one ring, and a polygon keeps its
 * {@link EARCUT_MAX_RINGS} largest rings, the limit `FillBucket` hands `classifyRings()`.
 */
function classifyRingRanges({coordinates, ringStarts}: ScaledRings): number[][] {
    const ringCount = ringStarts.length - 1;
    if (ringCount <= 1) return [ringCount === 1 ? [0] : []];

    const polygons: number[][] = [];
    const areas: number[] = [];
    let polygon: number[] | undefined;
    let ccw: boolean | undefined;
    for (let ring = 0; ring < ringCount; ring++) {
        const area = signedArea(coordinates, ringStarts[ring], ringStarts[ring + 1]);
        if (area === 0) continue;

        areas[ring] = Math.abs(area);
        ccw ??= area < 0;
        if (polygon && ccw !== area < 0) {
            polygon.push(ring);
            continue;
        }
        if (polygon) polygons.push(polygon);
        polygon = [ring];
    }
    if (polygon) polygons.push(polygon);

    return polygons.map(rings => rings.length <= EARCUT_MAX_RINGS ? rings :
        [rings[0], ...rings.slice(1).sort((a, b) => areas[b] - areas[a]).slice(0, EARCUT_MAX_RINGS - 1)]);
}

/** The signed area of the ring of vertices `[start, end)`, as `calculateSignedArea()` computes it for a ring of points. */
function signedArea(coordinates: number[], start: number, end: number): number {
    let sum = 0;
    for (let i = start, j = end - 1; i < end; j = i++) {
        sum += (coordinates[j * 2] - coordinates[i * 2]) * (coordinates[i * 2 + 1] + coordinates[j * 2 + 1]);
    }
    return sum;
}

/** Triangulates the rings `polygon` lists, the first being the outer ring, and lists their outline edges. */
function buildEarcutMesh({coordinates, ringStarts}: ScaledRings, polygon: number[]): FillMesh {
    const allRings = polygon.length === ringStarts.length - 1 && polygon.every((ring, i) => ring === i);
    const flattenedVertices: number[] = allRings ? coordinates : [];
    const holeIndices: number[] = [];
    const lineIndexLists: number[][] = [];
    for (const ring of polygon) {
        const first = allRings ? ringStarts[ring] : flattenedVertices.length / 2;
        const count = ringStarts[ring + 1] - ringStarts[ring];
        if (ring !== polygon[0] && count > 0) holeIndices.push(first);

        if (!allRings) {
            for (let i = ringStarts[ring] * 2; i < ringStarts[ring + 1] * 2; i++) flattenedVertices.push(coordinates[i]);
        }
        const line: number[] = [];
        appendRingOutline(lineIndexList(line), first, first + count, false);
        lineIndexLists.push(line);
    }
    const triangleIndices = fixWindingOrder(flattenedVertices, earcut(flattenedVertices, holeIndices));
    return {flattenedVertices, triangleIndices, lineIndexLists};
}

/**
 * The bounding box of the vertices `[start, end)` as a ring of its two corners, which is all
 * `FeatureIndex.insert()` reads from a ring. No vertices give an empty ring.
 */
function buildBoundingBox(vertexBuffer: Int32Array | Uint32Array, vertexOffsets: Uint32Array | undefined, start: number, end: number, scale: number): Point[] {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let vertex = start; vertex < end; vertex++) {
        const offset = (vertexOffsets ? vertexOffsets[vertex] : vertex) * 2;
        const x = vertexBuffer[offset];
        const y = vertexBuffer[offset + 1];
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
    }
    return minX > maxX ? [] : [
        new Point(scaleCoordinate(minX, scale), scaleCoordinate(minY, scale)),
        new Point(scaleCoordinate(maxX, scale), scaleCoordinate(maxY, scale)),
    ];
}

/** The {@link buildBoundingBox} of each ring of polygon feature `index`. */
export function buildRingBoundingBoxes(geometryVector: GeometryVector, index: number, scale: number): Point[][] {
    const {vertexBuffer, vertexOffsets, topologyVector} = geometryVector;
    const ringOffsets = topologyVector.ringOffsets;
    const boxes: Point[][] = [];
    const endRing = endRingOf(topologyVector, index);
    for (let ring = firstRingOf(topologyVector, index); ring < endRing; ring++) {
        boxes.push(buildBoundingBox(vertexBuffer, vertexOffsets, ringOffsets[ring], ringOffsets[ring + 1], scale));
    }
    return boxes;
}

/** The {@link buildBoundingBox} of all vertices of feature `index` of a pre-tessellated layer, as its only ring. */
export function buildTessellatedBoundingBox(geometryVector: GpuVector, index: number, scale: number): Point[][] {
    const {vertexBase, numVertices} = locateTessellatedFeature(geometryVector, index);
    const box = buildBoundingBox(geometryVector.vertexBuffer, undefined, vertexBase, vertexBase + numVertices, scale);
    return box.length ? [box] : [];
}
