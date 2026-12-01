/**
 * The cross product of the edges from vertex `a` to `b` and from `a` to `c`, positive for a triangle
 * that winds clockwise in tile coordinates.
 */
export function triangleCrossProduct(vertexBuffer: Int32Array | Uint32Array, a: number, b: number, c: number): number {
    const ax = vertexBuffer[a * 2], ay = vertexBuffer[a * 2 + 1];
    const bx = vertexBuffer[b * 2], by = vertexBuffer[b * 2 + 1];
    const cx = vertexBuffer[c * 2], cy = vertexBuffer[c * 2 + 1];
    return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}
