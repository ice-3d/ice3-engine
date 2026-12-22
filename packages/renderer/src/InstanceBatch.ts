import type {
  ICEBasicMaterial,
  ICEGeometry,
} from '@ice3/core';
import type { ICEGeometryRenderable } from './Renderables.js';

export interface ICEInstanceBatch {
  readonly id: string;
  readonly geometry: ICEGeometry;
  readonly material: ICEBasicMaterial;
  readonly instanceMatrices: Float32Array;
  /** 0..1 per instance, in the same order as `meshIds`. */
  readonly instanceOpacity: Float32Array;
  readonly semanticIds: readonly string[];
  readonly semanticIndices: Uint32Array;
  readonly meshIds: readonly string[];
  readonly materialKey: string;
}

export function collectInstanceBatches(
  renderables: readonly ICEGeometryRenderable[],
  output: ICEInstanceBatch[] = [],
): readonly ICEInstanceBatch[] {
  output.length = 0;
  // A batch that carries any mesh with opacity below 1 is drawn in the blended
  // pass, which cannot write depth. Opaque siblings must not ride along: with
  // no depth writes their far faces overwrite the near ones and they render
  // inside-out. Keep opaque and fading meshes in separate batches.
  const buckets = new Map<
    ICEGeometry,
    Map<ICEBasicMaterial, {
      opaque: ICEGeometryRenderable[];
      fading: ICEGeometryRenderable[];
    }>
  >();
  for (const renderable of renderables) {
    const byMaterial = buckets.get(renderable.mesh.geometry)
      ?? new Map<ICEBasicMaterial, {
        opaque: ICEGeometryRenderable[];
        fading: ICEGeometryRenderable[];
      }>();
    const group = byMaterial.get(renderable.mesh.material)
      ?? { opaque: [], fading: [] };
    if (renderable.opacity < 0.999) group.fading.push(renderable);
    else group.opaque.push(renderable);
    byMaterial.set(renderable.mesh.material, group);
    buckets.set(renderable.mesh.geometry, byMaterial);
  }
  const emit = (
    geometry: ICEGeometry,
    material: ICEBasicMaterial,
    group: ICEGeometryRenderable[],
    suffix: string,
  ): void => {
    if (group.length < 2) return;
    const instanceMatrices = new Float32Array(group.length * 16);
    const instanceOpacity = new Float32Array(group.length);
    const semanticIndices = new Uint32Array(group.length);
    for (let index = 0; index < group.length; index += 1) {
      instanceMatrices.set(group[index]!.worldMatrix, index * 16);
      instanceOpacity[index] = group[index]!.opacity;
      semanticIndices[index] = index;
    }
    output.push({
      id: `instance:${group[0]!.id}${suffix}`,
      geometry,
      material,
      instanceMatrices,
      instanceOpacity,
      semanticIds: group.map((renderable) => renderable.mesh.selectionId),
      semanticIndices,
      meshIds: group.map((renderable) => renderable.id),
      materialKey: [
        material.color,
        material.edgeColor ?? '',
        material.shading ?? '',
      ].join(':'),
    });
  };
  for (const [geometry, byMaterial] of buckets) {
    for (const [material, group] of byMaterial) {
      emit(geometry, material, group.opaque, '');
      emit(geometry, material, group.fading, ':fade');
    }
  }
  return output;
}

/**
 * 落单的网格：几何与材质组合只出现一次，实例化省不下开销，主通道仍按单体绘制。
 *
 * 单独抽出来是因为**每个附加通道都要画同一批东西**。深度通道漏掉这一条，
 * 落单的网格就既不参与遮挡也不接收遮蔽（SPEC-007 第 5 节）。
 */
export function renderablesOutsideInstanceBatches(
  renderables: readonly ICEGeometryRenderable[],
  batches: readonly ICEInstanceBatch[],
): ICEGeometryRenderable[] {
  const batched = new Set<string>();
  for (const batch of batches) {
    for (const id of batch.meshIds) batched.add(id);
  }
  return renderables.filter((renderable) => !batched.has(renderable.id));
}
