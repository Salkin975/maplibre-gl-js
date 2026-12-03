import {test, expect, vi, afterEach} from 'vitest';
import {readFileSync} from 'fs';
import path from 'path';
import {decodeTile, encodeTile, type FeatureGeometry, type FeatureTable, type SelectionVector} from '@maplibre/mlt';
import {featureFilter, type FilterSpecification} from '@maplibre/maplibre-gl-style-spec';
import {isColumnarBucket, selectColumnarFeatures} from './columnar_populate.ts';
import {MLTVectorTileLayer} from '../../../source/vector_tile_mlt.ts';

import type {BucketParameters} from '../../bucket.ts';
import type {TypedStyleLayer} from '../../../style/style_layer/typed_style_layer.ts';

type Row = {
    properties?: Record<string, string | number | boolean | null>;
    id?: number;
    /** MVT numbering: 1 = Point, 2 = LineString, 3 = Polygon. */
    type?: 1 | 2 | 3;
};

const GEOMETRIES: Record<1 | 2 | 3, FeatureGeometry> = {
    1: {type: 'Point', coordinates: [1, 2]},
    2: {type: 'LineString', coordinates: [[0, 0], [10, 10]]},
    3: {type: 'Polygon', coordinates: [[[0, 0], [10, 0], [10, 10], [0, 10]]]}
};

/** The MLT tiles of the integration assets, each with several layers. */
const REAL_TILES = ['5/17/10', '5/22/12', '14/8716/5685', '14/8717/5679'];

/** A layer of `rows`, encoded and decoded, so that its columns have the decoder's real shape. */
function table(rows: Row[]): FeatureTable {
    return decodeTile(encodeTile([{
        name: 'test',
        extent: 4096,
        features: rows.map(row => ({
            ...(row.id !== undefined && {id: row.id}),
            geometry: GEOMETRIES[row.type ?? 1],
            properties: row.properties ?? {}
        }))
    }]))[0];
}

function indices(selection: SelectionVector): number[] {
    return Array.from({length: selection.limit}, (_, i) => selection.getIndex(i));
}

function select(rows: Row[], filter: unknown, zoom = 0): number[] {
    return indices(selectColumnarFeatures(table(rows), filter as FilterSpecification, zoom));
}

/** Whether `filter` selects a layer of only `row`. */
function matches(filter: unknown, row: Row = {}, zoom = 0): boolean {
    return select([row], filter, zoom).length === 1;
}

type SupportOptions = {zoom?: number; layerId?: string; encoding?: 'mlt' | 'mvt'};

/** Whether the bucket of a layer with `filter` populates from the columns, by default an MLT layer at zoom 0. */
function isSupported(filter: unknown, {zoom = 0, layerId = 'layer', encoding = 'mlt'}: SupportOptions = {}): boolean {
    const layer = {id: layerId, filter} as unknown as TypedStyleLayer;
    return isColumnarBucket({encoding, layers: [layer], zoom} as BucketParameters<TypedStyleLayer>);
}

/** The indices of the features the row path's `featureFilter` selects. */
function rowPathSelection(filter: unknown, features: readonly object[], zoom: number): number[] {
    const rowFilter = featureFilter(filter as FilterSpecification, 'filter');
    return features.flatMap((feature, index) => (rowFilter.filter({zoom}, feature as any) ? [index] : []));
}

/** Filters over a layer's first properties in both syntaxes, with operands taken from its features. */
function filtersFor(layer: MLTVectorTileLayer): unknown[] {
    const filters: unknown[] = [
        ['==', '$type', 'Polygon'], ['!=', '$type', 'Point'], ['in', '$type', 'Point', 'LineString'],
        ['!in', '$type', 'Polygon'], ['has', '$id'], ['!has', '$id'], ['==', 'no_such_property', 'x'],
        ['!=', 'no_such_property', 'x'], ['!has', 'no_such_property']
    ];
    const features = Array.from({length: layer.length}, (_, i) => layer.feature(i));
    const id = features[0]?.id;
    if (typeof id === 'number') filters.push(['==', '$id', id], ['>', '$id', id], ['!in', '$id', id], ['==', ['id'], id]);

    const names = [...new Set(features.flatMap(feature => Object.keys(feature.properties)))].slice(0, 12);
    for (const name of names) {
        const samples = [...new Set(features.map(feature => feature.properties[name])
            .filter(value => ['string', 'number', 'boolean'].includes(typeof value)))].slice(0, 2);
        filters.push(['has', name], ['!has', name], ['!', ['has', name]], ['==', ['typeof', ['get', name]], 'string']);
        if (samples.length === 0) continue;

        const [first, second = first] = samples;
        filters.push(
            ['==', name, first], ['!=', name, first], ['in', name, first, second], ['!in', name, first, second],
            ['>', name, first], ['<=', name, second], ['all', ['has', name], ['!=', name, first]],
            ['any', ['==', name, first], ['==', name, second], ['==', '$type', 'Point']],
            ['none', ['==', name, first], ['==', '$type', 'Polygon']],
            ['==', ['get', name], first], ['case', ['==', ['get', name], first], true, false]
        );
        // Expressions order and match only numbers and strings
        if (typeof first !== 'boolean') filters.push(['<', ['get', name], second], ['match', ['get', name], samples, true, false]);
    }
    return filters;
}

afterEach(() => {
    vi.restoreAllMocks();
});

test('legacy == compares strings, numbers, the geometry type and the id', () => {
    expect(matches(['==', 'foo', 'bar'], {properties: {foo: 'bar'}})).toBe(true);
    expect(matches(['==', 'foo', 'bar'], {properties: {foo: 'baz'}})).toBe(false);
    expect(matches(['==', 'foo', 0], {properties: {foo: 0}})).toBe(true);
    expect(matches(['==', 'foo', 0], {properties: {foo: '0'}})).toBe(false);
    expect(matches(['==', 'foo', 0], {properties: {foo: false}})).toBe(false);
    expect(matches(['==', 'foo', 0], {})).toBe(false);
    expect(matches(['==', '$type', 'LineString'], {type: 1})).toBe(false);
    expect(matches(['==', '$type', 'LineString'], {type: 2})).toBe(true);
    expect(matches(['==', '$id', 1234], {id: 1234})).toBe(true);
    expect(matches(['==', '$id', 1234], {properties: {id: 1234}})).toBe(false);
});

test('legacy == null matches nothing and != null everything, since MLT stores null and missing alike', () => {
    expect(matches(['==', 'foo', null], {properties: {foo: 0}})).toBe(false);
    expect(matches(['==', 'foo', null], {properties: {foo: null}})).toBe(false);
    expect(matches(['!=', 'foo', null], {properties: {foo: 0}})).toBe(true);
    expect(matches(['!=', 'foo', null], {properties: {foo: null}})).toBe(true);
});

test('legacy != and the orderings compare only values of the same type', () => {
    expect(matches(['!=', 'foo', 0], {properties: {foo: 0}})).toBe(false);
    expect(matches(['!=', 'foo', 0], {properties: {foo: '0'}})).toBe(true);
    expect(matches(['!=', 'foo', 0], {})).toBe(true);
    expect(matches(['!=', '$type', 'LineString'], {type: 1})).toBe(true);
    expect(matches(['!=', '$id', 3], {id: 3})).toBe(false);
    expect(matches(['<', 'foo', 0], {properties: {foo: -1}})).toBe(true);
    expect(matches(['<', 'foo', 0], {properties: {foo: '-1'}})).toBe(false);
    expect(matches(['<=', 'foo', '0'], {properties: {foo: '-1'}})).toBe(true);
    expect(matches(['<=', 'foo', '0'], {properties: {foo: -1}})).toBe(false);
    expect(matches(['<', 'foo', 0], {})).toBe(false);
});

test('legacy in and !in, also with null and a list long enough to be sorted', () => {
    expect(matches(['in', 'foo'], {properties: {foo: 1}})).toBe(false);
    expect(matches(['in', 'foo', '0'], {properties: {foo: '0'}})).toBe(true);
    expect(matches(['in', 'foo', 0], {properties: {foo: '0'}})).toBe(false);
    expect(matches(['in', 'foo', null], {properties: {foo: null}})).toBe(true);
    expect(matches(['in', '$type', 'LineString', 'Polygon'], {type: 3})).toBe(true);
    expect(matches(['in', '$type', 'LineString', 'Polygon'], {type: 1})).toBe(false);
    expect(matches(['!in', 'foo'], {properties: {foo: 1}})).toBe(true);
    expect(matches(['!in', 'foo', 0], {})).toBe(true);
    expect(matches(['!in', 'foo', null], {properties: {foo: null}})).toBe(false);

    const large = ['in', 'foo', ...Array.from({length: 2000}, (_, i) => i)];
    expect(matches(large, {properties: {foo: 1999}})).toBe(true);
    expect(matches(large, {properties: {foo: 2000}})).toBe(false);
});

test('legacy all, any and none, also without children', () => {
    expect(matches(['any'], {properties: {foo: 1}})).toBe(false);
    expect(matches(['all'], {properties: {foo: 1}})).toBe(true);
    expect(matches(['none'], {properties: {foo: 1}})).toBe(true);
    expect(matches(['any', ['==', 'foo', 0], ['==', 'foo', 1]], {properties: {foo: 1}})).toBe(true);
    expect(matches(['all', ['==', 'foo', 0], ['==', 'foo', 1]], {properties: {foo: 1}})).toBe(false);
    expect(matches(['none', ['==', 'foo', 0], ['==', 'foo', 1]], {properties: {foo: 1}})).toBe(false);
});

test('legacy has and !has, with the geometry type always present', () => {
    expect(matches(['has', 'foo'], {properties: {foo: false}})).toBe(true);
    expect(matches(['has', 'foo'], {})).toBe(false);
    expect(matches(['!has', 'foo'], {})).toBe(true);
    expect(matches(['has', '$type'], {})).toBe(true);
    expect(matches(['!has', '$type'], {})).toBe(false);
    expect(matches(['has', '$id'], {})).toBe(false);
    expect(matches(['has', '$id'], {id: 3})).toBe(true);
});

test('expressions read get, id and literal operands', () => {
    const rows: Row[] = [{properties: {rank: 1}, id: 10}, {properties: {rank: 2}, id: 11}, {properties: {rank: 3}, id: 12}];
    expect(select(rows, ['==', ['get', 'rank'], ['literal', 2]])).toEqual([1]);
    expect(select(rows, ['in', ['get', 'rank'], ['literal', [2, 3]]])).toEqual([1, 2]);
    expect(select(rows, ['==', ['id'], 11])).toEqual([1]);
    expect(select(rows, ['!', ['==', ['get', 'rank'], 2]])).toEqual([0, 2]);
});

test('match becomes membership and case keeps first-match-wins', () => {
    const rows: Row[] = [{properties: {rank: 1, name: 'alpha'}}, {properties: {rank: 2, name: 'beta'}}, {properties: {rank: 3, name: 'gamma'}}];
    expect(select(rows, ['match', ['get', 'name'], ['alpha', 'gamma'], true, false])).toEqual([0, 2]);
    expect(select(rows, ['match', ['get', 'name'], 'beta', false, true])).toEqual([0, 2]);
    expect(select(rows, ['case', ['==', ['get', 'rank'], 2], false, ['>=', ['get', 'rank'], 2], true, false])).toEqual([2]);
});

test('the zoom is folded into case, in and has', () => {
    const rows: Row[] = [{properties: {rank: 1}}, {properties: {rank: 2}}];
    const zoomCase = ['case', ['>=', ['zoom'], 14], true, false];
    expect(select(rows, zoomCase, 14)).toEqual([0, 1]);
    expect(select(rows, zoomCase, 13)).toEqual([]);
    const inZooms = ['in', ['zoom'], ['literal', [14, 15]]];
    expect(select(rows, inZooms, 14)).toEqual([0, 1]);
    expect(select(rows, inZooms, 13)).toEqual([]);
    expect(select(rows, ['has', ['zoom']])).toEqual([0, 1]);
});

test('a leaf selects a feature without a value where the style spec matches null', () => {
    const rows: Row[] = [{properties: {rank: 1}}, {properties: {}}, {properties: {rank: 3}}];
    expect(select(rows, ['==', ['get', 'rank'], null])).toEqual([1]);
    expect(select(rows, ['!=', ['get', 'rank'], null])).toEqual([0, 2]);
    expect(select(rows, ['!=', ['get', 'rank'], 1])).toEqual([1, 2]);
    expect(select(rows, ['in', ['get', 'rank'], ['literal', [1, null]]])).toEqual([0, 1]);
    expect(select(rows, ['in', ['get', 'rank'], ['literal', [1]]])).toEqual([0]);
    expect(select(rows, ['match', ['get', 'rank'], 1, false, true])).toEqual([1, 2]);
    expect(select(rows, ['<', ['get', 'rank'], 5])).toEqual([0, 2]);
});

test('a property without a column is missing on every feature, also within the candidates', () => {
    const rows: Row[] = [{properties: {rank: 1}}, {properties: {rank: 2}}, {properties: {rank: 3}}];
    expect(select(rows, ['!=', ['get', 'absent'], 1])).toEqual([0, 1, 2]);
    expect(select(rows, ['in', ['get', 'absent'], ['literal', ['x', null]]])).toEqual([0, 1, 2]);
    expect(select(rows, ['all', ['>', ['get', 'rank'], 1], ['!=', ['get', 'absent'], 1]])).toEqual([1, 2]);
});

test('typeof names a missing value null', () => {
    const rows: Row[] = [{properties: {y: 5}}, {properties: {}}, {properties: {y: 7}}];
    expect(select(rows, ['==', ['typeof', ['get', 'y']], 'number'])).toEqual([0, 2]);
    expect(select(rows, ['==', ['typeof', ['get', 'y']], 'null'])).toEqual([1]);
    expect(select(rows, ['!=', ['typeof', ['get', 'y']], 'number'])).toEqual([1]);
    expect(select(rows, ['==', ['typeof', ['get', 'absent']], 'null'])).toEqual([0, 1, 2]);
});

test('each child of all tests only the features the children before it kept', () => {
    const kind = ['a', 'b', 'a', 'a', 'b', 'a', 'a', 'b', 'a', 'a', 'b'];
    const name = ['x', null, 'y', 'x', 'x', null, 'y', 'x', null, 'y', 'x'];
    const rows = kind.map((k, i) => ({properties: {kind: k, name: name[i]}}));
    expect(select(rows, ['all', ['==', 'kind', 'a'], ['==', 'name', 'x']])).toEqual([0, 3]);
    expect(select(rows, ['all', ['==', 'kind', 'a'], ['!=', 'name', 'x']])).toEqual([2, 5, 6, 8, 9]);
    expect(select(rows, ['all', ['==', 'kind', 'a'], ['!in', 'name', 'y']])).toEqual([0, 3, 5, 8]);
    expect(select(rows, ['all', ['==', 'kind', 'a'], ['any', ['==', 'name', 'y'], ['!has', 'name']]])).toEqual([2, 5, 6, 8, 9]);
    expect(select(rows, ['all', ['==', 'kind', 'a'], ['none', ['==', 'name', 'x']]])).toEqual([2, 5, 6, 8, 9]);
});

test('a filter the columns cannot answer keeps the bucket off the columns', () => {
    expect(isSupported(['within', {}])).toBe(false);
    expect(isSupported(['==', ['to-string', ['get', 'name']], 'alpha'])).toBe(false);
    expect(isSupported(['==', ['get', 'a'], ['get', 'b']])).toBe(false);
    expect(isSupported(['in', ['get', 'x'], ['get', 'y']])).toBe(false);
    expect(isSupported(['>', ['geometry-type'], 'Point'])).toBe(false);
    expect(isSupported(['>=', ['zoom'], ['get', 'rank']], {zoom: 10})).toBe(false);
    expect(isSupported(['match', ['get', 'name'], 'alpha', true, 'nope'])).toBe(false);
    expect(isSupported(['case', ['==', ['get', 'rank'], 2], true])).toBe(false);
    expect(isSupported(['==', ['typeof', ['geometry-type']], 'string'])).toBe(false);
    expect(isSupported(['has', 'name', ['literal', {name: 1}]])).toBe(false);
    expect(isSupported(['==', ['global-state', 'active'], true])).toBe(false);
    // Mixed syntax reads "rank" as a string literal, only the row path reproduces that
    expect(isSupported(['==', 'rank', ['literal', 2]])).toBe(false);
    expect(isSupported(42)).toBe(false);
});

test('a bucket populates from the columns only for an MLT layer with a plannable filter', () => {
    expect(isSupported(['>=', 'rank', 2])).toBe(true);
    expect(isSupported(undefined)).toBe(true);
    expect(isSupported(['>=', 'rank', 2], {encoding: 'mvt'})).toBe(false);
});

test('a filter the columns cannot answer is reported once, naming the part that cannot be planned', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const filter = ['all', ['>=', 'rank', 2], ['within', {}]];

    expect(isSupported(filter, {layerId: 'warn-once', encoding: 'mvt'})).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    expect(isSupported(filter, {layerId: 'warn-once'})).toBe(false);
    expect(isSupported(filter, {zoom: 1, layerId: 'warn-once'})).toBe(false);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe('layer "warn-once": filter is not supported: ["within",{}]');
});

test('the columns select what featureFilter selects on the rows of hand-made features', () => {
    const rows: Row[] = [
        {properties: {class: 'park', rank: 3, open: true}, id: 1, type: 3},
        {properties: {class: 'road', rank: 7}, id: 2, type: 2},
        {properties: {class: 'park', open: false}, id: 3, type: 1},
        {properties: {rank: 0, label: 'x'}, type: 3},
        {properties: {class: 'water', rank: 7, open: true}, id: 5, type: 2}
    ];
    const features = rows.map(row => ({type: row.type, properties: row.properties, id: row.id}));
    const filters: unknown[] = [
        ['==', 'class', 'park'], ['!=', 'class', 'park'], ['<', 'rank', 5], ['>=', 'rank', 3],
        ['in', 'class', 'park', 'water'], ['!in', 'class', 'park'], ['has', 'open'], ['!has', 'rank'],
        ['==', 'open', true], ['in', '$type', 'Polygon'], ['!=', '$type', 'Point'], ['==', '$id', 2], ['in', '$id', 1, 5],
        ['all', ['==', 'class', 'park'], ['has', 'rank']], ['any', ['>', 'rank', 5], ['==', '$type', 'Point']],
        ['none', ['has', 'class'], ['==', 'rank', 7]],
        ['==', ['get', 'class'], 'park'], ['!=', ['get', 'rank'], 7], ['<=', ['get', 'rank'], 3],
        ['in', ['get', 'class'], ['literal', ['road', 'water']]], ['==', ['geometry-type'], 'LineString'],
        ['match', ['get', 'class'], ['park', 'water'], true, false], ['match', ['get', 'rank'], 7, false, true],
        ['case', ['has', 'open'], ['==', ['get', 'open'], true], ['==', ['get', 'rank'], 0]],
        ['==', ['typeof', ['get', 'open']], 'boolean'], ['!', ['has', 'label']], ['==', ['id'], 3],
        ['all', ['>=', ['zoom'], 10], ['==', ['get', 'rank'], 7]], ['any', ['<', ['zoom'], 10], ['has', 'label']]
    ];

    for (const filter of filters) {
        for (const zoom of [5, 12]) {
            expect(select(rows, filter, zoom), `${JSON.stringify(filter)} at zoom ${zoom}`).toEqual(rowPathSelection(filter, features, zoom));
        }
    }
});

test('the columns select what featureFilter selects on the rows of every layer of the real MLT tiles', () => {
    // featureFilter warns for every row whose value does not have the type an expression expects
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const tile of REAL_TILES) {
        const file = path.join(__dirname, '../../../../test/integration/assets/tiles/mlt', `${tile}.mlt`);
        for (const featureTable of decodeTile(new Uint8Array(readFileSync(file)))) {
            const layer = new MLTVectorTileLayer(featureTable);
            const features = Array.from({length: layer.length}, (_, i) => layer.feature(i));
            for (const filter of filtersFor(layer)) {
                const actual = indices(selectColumnarFeatures(featureTable, filter as FilterSpecification, 14));
                expect(actual, `${tile} ${featureTable.name} ${JSON.stringify(filter)}`).toEqual(rowPathSelection(filter, features, 14));
            }
        }
    }
}, 30000);
