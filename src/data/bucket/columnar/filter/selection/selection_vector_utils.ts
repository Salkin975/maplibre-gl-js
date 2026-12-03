import {ConstSelectionVector, FlatSelectionVector} from '@maplibre/mlt';

import type {SelectionVector} from '@maplibre/mlt';

/** The first `count` of `selectedIndices` as a selection of `[0, size)`, constant when it is empty or full. */
export function selectionOf(selectedIndices: Uint32Array, count: number, size: number): SelectionVector {
    if (count === 0) return ConstSelectionVector.empty(size);
    if (count === size) return ConstSelectionVector.full(size);
    return new FlatSelectionVector(selectedIndices, count);
}

/** A copy of `selection` that can be narrowed in place, so the caller's selection stays as it was. */
export function copySelection(selection: SelectionVector | undefined): SelectionVector | undefined {
    if (!selection || selection instanceof ConstSelectionVector) return selection;
    return new FlatSelectionVector(selection.selectionValues().slice(0, selection.limit));
}

/** Selects the indices in `[0, size)` for which `matches` is true, narrows `selection` in place if given. */
export function scanSelection(
    size: number,
    matches: (index: number) => boolean,
    selection?: SelectionVector,
): SelectionVector {
    if (selection instanceof ConstSelectionVector) {
        if (selection.limit === 0) return selection;
        selection = undefined;
    }

    if (!selection) {
        const selectedIndices = new Uint32Array(size);
        let writeIndex = 0;
        for (let index = 0; index < size; index++) {
            if (matches(index)) selectedIndices[writeIndex++] = index;
        }
        return selectionOf(selectedIndices, writeIndex, size);
    }

    const limit = selection.limit;
    let writeIndex = 0;
    for (let i = 0; i < limit; i++) {
        const index = selection.getIndex(i);
        if (matches(index)) selection.setIndex(writeIndex++, index);
    }
    selection.setLimit(writeIndex);
    return selection;
}

/** Marks the features `selection` selects with 1 in `isSelected`. */
function markSelected(selection: SelectionVector, isSelected: Uint8Array): Uint8Array {
    for (let i = 0; i < selection.limit; i++) {
        isSelected[selection.getIndex(i)] = 1;
    }
    return isSelected;
}

/** The features in `[0, size)` that any of `vectors` selects. */
export function unionSelectionVectors(vectors: SelectionVector[], size: number): SelectionVector {
    if (vectors.length === 0) return ConstSelectionVector.empty(size);
    if (vectors.length === 1) return vectors[0];
    // A vector that covers the whole range makes the union the whole range
    if (vectors.some((vector) => vector.limit === size)) return ConstSelectionVector.full(size);

    const isSelected = new Uint8Array(size);
    for (const vector of vectors) markSelected(vector, isSelected);
    return scanSelection(size, (index) => isSelected[index] === 1);
}

/** The features that both `left` and `right` select, both in feature order. */
export function intersectSelectionVectors(left: SelectionVector, right: SelectionVector): SelectionVector {
    if (left.limit === 0 || right.limit === 0) {
        return ConstSelectionVector.empty(Math.max(left.capacity, right.capacity));
    }

    // A full ConstSelectionVector is the identity, a FlatSelectionVector filling its capacity is not
    if (left instanceof ConstSelectionVector) return right;
    if (right instanceof ConstSelectionVector) return left;

    const selectedIndices = new Uint32Array(Math.min(left.limit, right.limit));
    let writeIndex = 0;
    let leftIndex = 0;
    let rightIndex = 0;
    while (leftIndex < left.limit && rightIndex < right.limit) {
        const leftValue = left.getIndex(leftIndex);
        const rightValue = right.getIndex(rightIndex);
        if (leftValue === rightValue) {
            selectedIndices[writeIndex++] = leftValue;
            leftIndex++;
            rightIndex++;
        } else if (leftValue < rightValue) {
            leftIndex++;
        } else {
            rightIndex++;
        }
    }
    return new FlatSelectionVector(selectedIndices, writeIndex);
}

/**
 * The features in `[0, size)` that `selection` leaves out. With `candidates`, only the candidates that
 * `selection` leaves out. Neither `selection` nor `candidates` is changed.
 */
export function complementSelection(
    selection: SelectionVector,
    size: number,
    candidates?: SelectionVector,
): SelectionVector {
    if (selection.limit === 0) return copySelection(candidates) ?? ConstSelectionVector.full(size);
    if (selection.limit === size) return ConstSelectionVector.empty(size);
    const isSelected = markSelected(selection, new Uint8Array(size));
    return scanSelection(size, (index) => isSelected[index] === 0, copySelection(candidates));
}
