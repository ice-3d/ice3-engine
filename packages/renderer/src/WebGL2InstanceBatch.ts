import type {
  ICEBasicMaterial,
  ICEGeometry,
} from '@ice3/core';
import { WebGL2GeometryCache } from './WebGL2GeometryCache.js';
import type { ICEGeometryRenderable } from './Renderables.js';
import { WebGL2Program } from './WebGL2Program.js';
import type { ICEInstanceBatch } from './InstanceBatch.js';

export type { ICEGeometryRenderable } from './Renderables.js';
export {
  collectInstanceBatches,
  renderablesOutsideInstanceBatches,
  type ICEInstanceBatch,
} from './InstanceBatch.js';

export interface WebGL2InstanceEntry {
  readonly vertexArray: WebGLVertexArrayObject;
  /** Geometry the VAO's vertex buffers and index counts were built for. */
  readonly geometry: ICEGeometry;
  readonly matrixBuffer: WebGLBuffer;
  readonly opacityBuffer: WebGLBuffer;
  readonly semanticBuffer: WebGLBuffer;
  readonly triangleIndexBuffer: WebGLBuffer;
  readonly edgeIndexBuffer: WebGLBuffer | null;
  readonly triangleCount: number;
  readonly edgeCount: number;
  instanceCount: number;
  /** Upload footprint; changes with the instance count, so not readonly. */
  bytes: number;
  matrixSnapshot: Float32Array;
  opacitySnapshot: Float32Array;
  semanticSnapshot: Uint32Array;
}

export type WebGL2InstanceUploadStats = {
  readonly calls: number;
  readonly bytes: number;
  readonly skippedBatches: number;
  readonly fullUploads: number;
  readonly rangedUploads: number;
};

function changedFloatRange(
  previous: Float32Array,
  next: Float32Array,
): readonly [number, number] | null {
  let first = -1;
  let last = -1;
  for (let index = 0; index < next.length; index += 1) {
    if (previous[index] === next[index]) continue;
    if (first < 0) first = index;
    last = index;
  }
  return first < 0 ? null : [first, last + 1];
}

function changedUintRange(
  previous: Uint32Array,
  next: Uint32Array,
): readonly [number, number] | null {
  let first = -1;
  let last = -1;
  for (let index = 0; index < next.length; index += 1) {
    if (previous[index] === next[index]) continue;
    if (first < 0) first = index;
    last = index;
  }
  return first < 0 ? null : [first, last + 1];
}

export class WebGL2InstanceCache {
  private readonly entries = new Map<string, WebGL2InstanceEntry>();
  private active = new Set<string>();
  private gl: WebGL2RenderingContext | null = null;
  private fallbacks = 0;
  private stats = {
    calls: 0,
    bytes: 0,
    skippedBatches: 0,
    fullUploads: 0,
    rangedUploads: 0,
  };

  retain(
    gl: WebGL2RenderingContext,
    geometryCache: WebGL2GeometryCache,
    batch: ICEInstanceBatch,
  ): Readonly<WebGL2InstanceEntry> | undefined {
    this.gl = gl;
    this.active.add(batch.id);
    const geometry = geometryCache.retain(gl, batch.geometry);
    const existing = this.entries.get(batch.id);
    if (existing && existing.geometry !== batch.geometry) {
      // The batch id names the same meshes but their geometry was swapped
      // (a pool slot changing model): the cached VAO still points at the old
      // vertex buffers, so rebuild the entry for the new geometry.
      this.deleteEntry(existing);
      this.entries.delete(batch.id);
    }
    const reusable = this.entries.get(batch.id);
    if (reusable) {
      const instanceCount = batch.semanticIds.length;
      if (reusable.instanceCount !== instanceCount) {
        this.uploadAll(gl, reusable, batch);
        return reusable;
      }

      const matrixRange = changedFloatRange(
        reusable.matrixSnapshot,
        batch.instanceMatrices,
      );
      const opacityRange = changedFloatRange(
        reusable.opacitySnapshot,
        batch.instanceOpacity,
      );
      const semanticRange = changedUintRange(
        reusable.semanticSnapshot,
        batch.semanticIndices,
      );
      if (!matrixRange && !opacityRange && !semanticRange) {
        this.stats.skippedBatches += 1;
        return reusable;
      }

      gl.bindBuffer(gl.ARRAY_BUFFER, reusable.matrixBuffer);
      if (matrixRange) {
        this.uploadRange(
          gl,
          reusable.matrixBuffer,
          batch.instanceMatrices,
          matrixRange,
        );
        reusable.matrixSnapshot = batch.instanceMatrices.slice();
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, reusable.opacityBuffer);
      if (opacityRange) {
        this.uploadRange(
          gl,
          reusable.opacityBuffer,
          batch.instanceOpacity,
          opacityRange,
        );
        reusable.opacitySnapshot = batch.instanceOpacity.slice();
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, reusable.semanticBuffer);
      if (semanticRange) {
        this.uploadRange(
          gl,
          reusable.semanticBuffer,
          batch.semanticIndices,
          semanticRange,
        );
        reusable.semanticSnapshot = batch.semanticIndices.slice();
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      return reusable;
    }

    const vertexArray = gl.createVertexArray();
    const matrixBuffer = gl.createBuffer();
    const opacityBuffer = gl.createBuffer();
    const semanticBuffer = gl.createBuffer();
    if (!vertexArray || !matrixBuffer || !opacityBuffer || !semanticBuffer) {
      gl.deleteVertexArray(vertexArray);
      gl.deleteBuffer(matrixBuffer);
      gl.deleteBuffer(opacityBuffer);
      gl.deleteBuffer(semanticBuffer);
      this.fallbacks += 1;
      return undefined;
    }
    gl.bindVertexArray(vertexArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, geometry.positionBuffer);
    gl.enableVertexAttribArray(WebGL2Program.POSITION_ATTRIBUTE);
    gl.vertexAttribPointer(
      WebGL2Program.POSITION_ATTRIBUTE,
      3,
      gl.FLOAT,
      false,
      0,
      0,
    );
    if (geometry.colorBuffer) {
      gl.bindBuffer(gl.ARRAY_BUFFER, geometry.colorBuffer);
      gl.enableVertexAttribArray(WebGL2Program.COLOR_ATTRIBUTE);
      gl.vertexAttribPointer(
        WebGL2Program.COLOR_ATTRIBUTE,
        3,
        gl.FLOAT,
        false,
        0,
        0,
      );
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, geometry.triangleIndexBuffer);

    gl.bindBuffer(gl.ARRAY_BUFFER, matrixBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, batch.instanceMatrices, gl.DYNAMIC_DRAW);
    for (let column = 0; column < 4; column += 1) {
      const location = WebGL2Program.INSTANCE_MATRIX_ATTRIBUTE + column;
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(
        location,
        4,
        gl.FLOAT,
        false,
        64,
        column * 16,
      );
      gl.vertexAttribDivisor(location, 1);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, opacityBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, batch.instanceOpacity, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(WebGL2Program.INSTANCE_OPACITY_ATTRIBUTE);
    gl.vertexAttribPointer(
      WebGL2Program.INSTANCE_OPACITY_ATTRIBUTE,
      1,
      gl.FLOAT,
      false,
      0,
      0,
    );
    gl.vertexAttribDivisor(WebGL2Program.INSTANCE_OPACITY_ATTRIBUTE, 1);
    gl.bindBuffer(gl.ARRAY_BUFFER, semanticBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, batch.semanticIndices, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(WebGL2Program.INSTANCE_SEMANTIC_ATTRIBUTE);
    gl.vertexAttribPointer(
      WebGL2Program.INSTANCE_SEMANTIC_ATTRIBUTE,
      1,
      gl.UNSIGNED_INT,
      false,
      0,
      0,
    );
    gl.vertexAttribDivisor(WebGL2Program.INSTANCE_SEMANTIC_ATTRIBUTE, 1);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    const entry: WebGL2InstanceEntry = {
      vertexArray,
      geometry: batch.geometry,
      matrixBuffer,
      opacityBuffer,
      semanticBuffer,
      triangleIndexBuffer: geometry.triangleIndexBuffer,
      edgeIndexBuffer: geometry.edgeIndexBuffer,
      triangleCount: geometry.triangleCount,
      edgeCount: geometry.edgeCount,
      instanceCount: batch.semanticIds.length,
      bytes: batch.instanceMatrices.byteLength
        + batch.instanceOpacity.byteLength
        + batch.semanticIndices.byteLength,
      matrixSnapshot: batch.instanceMatrices.slice(),
      opacitySnapshot: batch.instanceOpacity.slice(),
      semanticSnapshot: batch.semanticIndices.slice(),
    };
    this.entries.set(batch.id, entry);
    this.stats.calls += 3;
    this.stats.bytes += entry.bytes;
    this.stats.fullUploads += 1;
    return entry;
  }

  beginFrame(): void {
    this.active = new Set();
    this.fallbacks = 0;
    this.stats = {
      calls: 0,
      bytes: 0,
      skippedBatches: 0,
      fullUploads: 0,
      rangedUploads: 0,
    };
  }

  endFrame(): void {
    for (const [id, entry] of this.entries) {
      if (this.active.has(id)) continue;
      this.deleteEntry(entry);
      this.entries.delete(id);
    }
  }

  clear(): void {
    this.entries.clear();
    this.active.clear();
    this.gl = null;
    this.fallbacks = 0;
  }

  dispose(): void {
    if (this.gl) {
      for (const entry of this.entries.values()) {
        this.deleteEntry(entry);
      }
    }
    this.clear();
  }

  get fallbackCount(): number {
    return this.fallbacks;
  }

  get totalBytes(): number {
    return [...this.entries.values()]
      .reduce((sum, entry) => sum + entry.bytes, 0);
  }

  get uploadStats(): Readonly<WebGL2InstanceUploadStats> {
    return this.stats;
  }

  private uploadRange(
    gl: WebGL2RenderingContext,
    buffer: WebGLBuffer,
    data: Float32Array | Uint32Array,
    range: readonly [number, number],
  ): void {
    const byteOffset = range[0] * data.BYTES_PER_ELEMENT;
    const view = data.subarray(range[0], range[1]);
    gl.bufferSubData(gl.ARRAY_BUFFER, byteOffset, view);
    this.stats.calls += 1;
    this.stats.bytes += view.byteLength;
    this.stats.rangedUploads += 1;
  }

  private uploadAll(
    gl: WebGL2RenderingContext,
    entry: WebGL2InstanceEntry,
    batch: ICEInstanceBatch,
  ): void {
    gl.bindBuffer(gl.ARRAY_BUFFER, entry.matrixBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, batch.instanceMatrices, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, entry.opacityBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, batch.instanceOpacity, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, entry.semanticBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, batch.semanticIndices, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    entry.instanceCount = batch.semanticIds.length;
    entry.bytes = batch.instanceMatrices.byteLength
      + batch.instanceOpacity.byteLength
      + batch.semanticIndices.byteLength;
    entry.matrixSnapshot = batch.instanceMatrices.slice();
    entry.opacitySnapshot = batch.instanceOpacity.slice();
    entry.semanticSnapshot = batch.semanticIndices.slice();
    this.stats.calls += 3;
    this.stats.bytes += entry.bytes;
    this.stats.fullUploads += 1;
  }

  private deleteEntry(entry: WebGL2InstanceEntry): void {
    if (!this.gl) return;
    this.gl.deleteBuffer(entry.matrixBuffer);
    this.gl.deleteBuffer(entry.opacityBuffer);
    this.gl.deleteBuffer(entry.semanticBuffer);
    this.gl.deleteVertexArray(entry.vertexArray);
  }
}
