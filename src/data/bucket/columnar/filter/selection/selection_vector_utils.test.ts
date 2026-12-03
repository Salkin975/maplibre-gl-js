import {expect, test} from 'vitest';
import {FlatSelectionVector} from '@maplibre/mlt';
import {complementSelection} from './selection_vector_utils.ts';

import type {SelectionVector} from '@maplibre/mlt';

function selected(selection: SelectionVector): number[] {
    return Array.from({length: selection.limit}, (_, i) => selection.getIndex(i));
}

test('complementSelection selects every feature the selection leaves out', () => {
    expect(selected(complementSelection(new FlatSelectionVector(new Uint32Array([1])), 3))).toEqual([0, 2]);
});

test('complementSelection stays within the candidates', () => {
    const candidates = new FlatSelectionVector(new Uint32Array([0, 2, 3]));
    const selection = new FlatSelectionVector(new Uint32Array([2]));
    expect(selected(complementSelection(selection, 5, candidates))).toEqual([0, 3]);
    expect(selected(candidates)).toEqual([0, 2, 3]);
});
