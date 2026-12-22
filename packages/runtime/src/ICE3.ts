import {
  ICEEngineError,
  ICEEventDispatcher,
  ICEMesh,
  ICEPerspectiveCamera,
  ICEScene,
  type ICEDiagnostic,
  type ICEGeometry,
  type ICENode,
} from '@ice3/core';
import {
  selectDefaultRendererBackend,
  WebGL2RendererBackend,
  type ICE3RendererPreference,
  type ICE3RendererSelection,
  type ICERendererBackend,
  type ICEScreenPoint,
  type ICEViewport,
} from '@ice3/renderer';
import { ICE2DCanvasPainter } from './layer/ICE2DCanvasPainter.js';
import { ICE2DLayer } from './layer/ICE2DLayer.js';
import { ICE2DLayerRouter } from './layer/ICE2DLayerRouter.js';
import { ICEWorldLayer } from './layer/ICEWorldLayer.js';
import {
  ICEInputRouter,
  type ICEInputEvent,
  type ICEInputTarget,
  type ICEKeyboardInputEvent,
} from './input/ICEInputRouter.js';
import { pickSceneNode } from './input/ICEScenePicker.js';
import {
  isSelectionClick,
  selectionForOutcome,
  type ICEPickOutcome,
} from './input/ICESelectionGesture.js';
import { ICEInteractionState } from './ICEInteractionState.js';
import { projectWorldPoint, type ICEProjectedPoint } from './ICEProjection.js';
import {
  BrowserRenderScheduler,
  type ICERenderScheduler,
} from './ICERenderScheduler.js';
import type { ICEVector3Tuple } from '@ice3/core';
import {
  collectSceneItems,
  raycastSceneNode,
  type ICERay,
  type ICESceneItem,
  type ICESceneQuery,
} from './query/ICESceneQuery.js';

export type ICE3Options = {
  readonly backend?: ICERendererBackend;
  readonly renderer?: ICE3RendererPreference;
  readonly scheduler?: ICERenderScheduler;
};

export type ICEEngineDiagnostics = {
  readonly frameId: number;
  readonly fps: number;
  readonly cpuFrameTimeMs: number;
  readonly backend: Readonly<{
    backend: 'webgl2' | 'webgpu' | 'fake';
    maxTextureSize: number;
    picking: boolean;
  }>;
  readonly rendererSelection: Readonly<ICE3RendererSelection>;
  readonly nodeCount: number;
  readonly layerCount: number;
  readonly labelCount: number;
  readonly dpr: number;
  readonly canvas: Readonly<{ width: number; height: number }>;
  readonly viewport: Readonly<ICEViewport>;
  readonly contextLossCount: number;
  readonly renderer: Readonly<{
    drawCalls: number;
    renderedInstances: number;
    renderedMeshes: number;
    renderedBatches: number;
    instancingFallbacks: number;
    gpuUploads: number;
    gpuEvictions: number;
    gpuBytes: number;
    instanceUploads: number;
    instanceUploadBytes: number;
  }>;
  readonly selectionCount: number;
  readonly lastPickTimeMs: number;
  readonly lastPickId?: string;
  readonly labels: readonly Readonly<{
    id: string;
    layerId: string;
    rect: Readonly<{ x: number; y: number; width: number; height: number }>;
  }>[];
  readonly lastDiagnostic?: Readonly<ICEDiagnostic>;
};

type EngineState = 'created' | 'initialized' | 'running' | 'stopped' | 'destroyed';

type PointerGesture = {
  readonly start: Readonly<{ x: number; y: number }>;
  readonly target: ICEInputTarget;
  dragged: boolean;
};

type ICEPickResult =
  | {
      readonly kind: 'hit';
      readonly node: ICENode;
      readonly selectionId: string;
    }
  | { readonly kind: 'empty' }
  | { readonly kind: 'error' };

const NAVIGATION_KEY_CODES = new Set([
  'ArrowUp',
  'ArrowLeft',
  'ArrowDown',
  'ArrowRight',
]);

export class ICE3 extends ICEEventDispatcher {
  private backend: ICERendererBackend;
  private readonly rendererPreference: ICE3RendererPreference | undefined;
  private rendererSelection: Readonly<ICE3RendererSelection>;
  private readonly scheduler: ICERenderScheduler;
  private readonly interaction = new ICEInteractionState();
  private readonly layers: ICE2DLayer[] = [];
  private readonly layerRouter = new ICE2DLayerRouter(() => this.layers);
  private readonly layerPainter = new ICE2DCanvasPainter();
  private readonly inputRouter = new ICEInputRouter({
    hitTestLayer: (point): ICEInputTarget | undefined => {
      const hit = this.layerRouter.hitTest(point);
      return hit
        ? { kind: 'layer', layerId: hit.layer.id, labelId: hit.label.id }
        : undefined;
    },
    pickScene: () => ({ kind: 'scene' }),
    dispatch: (target, event) => this.dispatchInput(target, event),
  });
  private state: EngineState = 'created';
  private host: HTMLElement | null = null;
  private baseCanvas: HTMLCanvasElement | null = null;
  private overlayCanvas: HTMLCanvasElement | null = null;
  private generatedBaseCanvas = false;
  private generatedOverlayCanvas = false;
  private scene: ICEScene | null = null;
  private camera: ICEPerspectiveCamera | null = null;
  private clipPlane: readonly [number, number, number, number] = [0, 0, 0, 0];
  private viewport: ICEViewport = { x: 0, y: 0, width: 1, height: 1 };
  private dpr = 1;
  private maxPixelRatio = Number.POSITIVE_INFINITY;
  private frameId = 0;
  private renderPending = false;
  private lastFrameAt = 0;
  private fps = 0;
  private cpuFrameTimeMs = 0;
  private contextLost = false;
  private contextLossCount = 0;
  private lastPickTimeMs = 0;
  private lastPickId: string | undefined;
  private readonly pointerGestures = new Map<number, PointerGesture>();
  private lastDiagnostic: ICEDiagnostic | undefined;
  private instancingFallbackReported = false;
  private pickGeneration = 0;
  private readonly removeInputListeners: Array<() => void> = [];
  private readonly handleWindowResize = (): void => {
    this.resize();
  };

  constructor(options: ICE3Options = {}) {
    super();
    if (options.backend && options.renderer) {
      throw new ICEEngineError(
        'ICE3_RENDERER_CONFIG_INVALID',
        'ICE3_RENDERER_CONFIG_INVALID: backend injection cannot be combined with a renderer preference',
      );
    }
    this.rendererPreference = options.renderer;
    this.backend = options.backend ?? new WebGL2RendererBackend();
    this.rendererSelection = {
      requested: options.backend
        ? 'custom'
        : options.renderer ?? 'webgl2',
      selected: this.backend.capabilities.backend,
      fallback: false,
      experimental: this.backend.capabilities.backend === 'webgpu',
    };
    this.scheduler = options.scheduler ?? new BrowserRenderScheduler();
  }

  init(target: string | HTMLElement): this {
    if (this.state !== 'created') {
      throw new ICEEngineError(
        'ICE3_ALREADY_INITIALIZED',
        'ICE3 engine can only be initialized once',
      );
    }
    if (
      this.rendererPreference === 'webgpu'
    ) {
      throw new ICEEngineError(
        'ICE3_RENDERER_ASYNC_REQUIRED',
        'ICE3_RENDERER_ASYNC_REQUIRED: webgpu requires initAsync()',
      );
    }
    return this.initializeWithBackend(target);
  }

  async initAsync(target: string | HTMLElement): Promise<this> {
    if (this.state !== 'created') {
      throw new ICEEngineError(
        'ICE3_ALREADY_INITIALIZED',
        'ICE3 engine can only be initialized once',
      );
    }
    if (this.rendererSelection.requested === 'custom') {
      return this.initializeWithBackend(target);
    }
    const selected = await selectDefaultRendererBackend(
      this.rendererPreference ?? 'webgl2',
    );
    this.backend = selected.backend;
    this.rendererSelection = selected.selection;
    try {
      return this.initializeWithBackend(target);
    } catch (error) {
      selected.backend.dispose();
      throw error;
    }
  }

  private initializeWithBackend(target: string | HTMLElement): this {
    if (typeof target === 'string') {
      const element = document.querySelector<HTMLElement>(target);
      if (!element) {
        throw new ICEEngineError(
          'ICE3_INVALID_TARGET',
          `ICE3_INVALID_TARGET: target not found: ${target}`,
        );
      }
      this.configureTarget(element);
    } else {
      this.configureTarget(target);
    }

    const canvas = this.baseCanvas;
    if (!canvas) {
      throw new ICEEngineError('ICE3_INVALID_TARGET', 'ICE3 canvas was not created');
    }

    try {
      this.backend.initialize({
        canvas,
        onContextLost: () => {
          this.contextLost = true;
          this.scheduler.cancelAll();
          this.renderPending = false;
          this.contextLossCount += 1;
          this.recordDiagnostic(
            'ICE3_CONTEXT_LOST',
            'The GPU context was lost; waiting for restoration',
            'warning',
          );
          this.trigger('CONTEXT_LOST');
        },
        onContextRestored: () => {
          this.contextLost = false;
          this.recordDiagnostic(
            'ICE3_CONTEXT_RESTORED',
            'The GPU context was restored',
            'info',
          );
          this.trigger('CONTEXT_RESTORED');
          this.requestRender('context-restored');
        },
        onError: (error) => {
          if (this.state === 'destroyed') return;
          this.recordDiagnostic(
            error.code,
            error.message,
            'error',
          );
        },
        onUploadReady: () => {
          // A texture finished decoding after the last frame; ask the scheduler
          // for one more frame so it becomes visible without user input.
          if (this.state === 'running') this.requestRender('upload-ready');
        },
      });
      window.addEventListener('resize', this.handleWindowResize);
      this.removeInputListeners.push(() =>
        window.removeEventListener('resize', this.handleWindowResize),
      );
      this.installInputEvents();
    } catch (error) {
      for (const remove of this.removeInputListeners.splice(0)) {
        remove();
      }
      if (this.generatedOverlayCanvas) {
        this.overlayCanvas?.remove();
      }
      if (this.generatedBaseCanvas) {
        this.baseCanvas?.remove();
      }
      this.overlayCanvas = null;
      this.baseCanvas = null;
      this.host = null;
      this.generatedOverlayCanvas = false;
      this.generatedBaseCanvas = false;
      throw error;
    }
    this.state = 'initialized';
    this.resize();
    return this;
  }

  setScene(scene: ICEScene): this {
    this.assertActive();
    this.scene = scene;
    this.requestRender('scene-changed');
    return this;
  }

  setCamera(camera: ICEPerspectiveCamera): this {
    this.assertActive();
    this.camera = camera;
    this.requestRender('camera-changed');
    return this;
  }

  setBackgroundColor(color: string): this {
    this.assertActive();
    this.backend.setBackgroundColor?.(color);
    this.requestRender('background-color');
    return this;
  }

  setShadows(enabled: boolean): this {
    this.assertActive();
    this.backend.setShadows?.(enabled);
    this.requestRender('shadows');
    return this;
  }

  /**
   * Cap the device pixel ratio used for the WebGL canvas and 2D overlay.
   * Zoomed-out far-LOD views do not show HiDPI detail, so capping a Retina
   * display to 1x cuts the fragment budget fourfold without visible loss.
   * Pass Infinity to restore the native device pixel ratio.
   */
  setMaxPixelRatio(cap: number): this {
    const next = Number.isFinite(cap)
      ? Math.max(0.5, Math.min(4, cap))
      : Number.POSITIVE_INFINITY;
    if (next !== this.maxPixelRatio) {
      this.maxPixelRatio = next;
      if (this.state === 'initialized' || this.state === 'running' || this.state === 'stopped') {
        this.resize();
      }
    }
    return this;
  }

  /**
   * Section plane `[nx, ny, nz, d]`: fragments with `dot(world, n) + d < 0`
   * are discarded. `null` (or a zero plane) disables clipping.
   */
  setClipPlane(plane: readonly [number, number, number, number] | null): this {
    this.assertActive();
    this.clipPlane = plane
      ? [plane[0], plane[1], plane[2], plane[3]]
      : [0, 0, 0, 0];
    this.backend.setClipPlane?.(this.clipPlane);
    this.requestRender('clip-plane');
    return this;
  }

  prepareRenderBatchGeometry(geometry: ICEGeometry): this {
    if (!this.backend.prepareBatchGeometry) {
      throw new ICEEngineError(
        'ICE3_RENDER_BATCH_ADAPTER_UNAVAILABLE',
        'The active renderer cannot stage adaptive batch geometry',
      );
    }
    this.backend.prepareBatchGeometry(geometry);
    return this;
  }

  releaseRenderBatchGeometry(geometry: ICEGeometry): this {
    this.backend.releaseBatchGeometry?.(geometry);
    return this;
  }

  prepareGeometry(
    geometry: ICEGeometry,
    update?: import('@ice3/core').ICEGeometryBufferUpdate,
  ): this {
    if (!this.backend.prepareGeometry) {
      throw new ICEEngineError(
        'ICE3_RENDER_GEOMETRY_UNAVAILABLE',
        'The active renderer cannot stage geometry updates',
      );
    }
    this.backend.prepareGeometry(geometry, update);
    return this;
  }

  releaseGeometry(geometry: ICEGeometry): this {
    this.backend.releaseGeometry?.(geometry);
    return this;
  }

  addLayer(layer: ICE2DLayer): this {
    this.assertActive();
    if (this.layers.some((item) => item.id === layer.id)) {
      throw new ICEEngineError(
        'ICE3_LAYER_ORDER_CONFLICT',
        `Duplicate ICE layer ID: ${layer.id}`,
      );
    }
    this.layers.push(layer);
    this.layers.sort((left, right) => left.order - right.order);
    this.requestRender('layer-added');
    return this;
  }

  removeLayer(layer: ICE2DLayer): this {
    const index = this.layers.indexOf(layer);
    if (index >= 0) {
      this.layers.splice(index, 1);
      this.requestRender('layer-removed');
    }
    return this;
  }

  start(): this {
    this.assertActive();
    if (this.state === 'running') {
      return this;
    }
    this.state = 'running';
    this.requestRender('started');
    return this;
  }

  stop(): this {
    this.assertActive();
    this.scheduler.cancelAll();
    this.renderPending = false;
    this.pointerGestures.clear();
    this.state = 'stopped';
    return this;
  }

  requestRender(_reason = 'requested'): this {
    this.assertActive();
    if (this.state !== 'running' || this.contextLost) {
      return this;
    }
    if (!this.scene || !this.camera) {
      this.recordDiagnostic(
        'ICE3_ENGINE_NOT_READY',
        'Scene and camera must be configured before rendering',
      );
      return this;
    }
    if (this.renderPending) {
      return this;
    }
    this.renderPending = true;
    this.scheduler.request(() => {
      this.renderPending = false;
      this.renderFrame();
    });
    return this;
  }

  project(position: ICEVector3Tuple): ICEProjectedPoint {
    this.assertActive();
    if (!this.camera) {
      throw new ICEEngineError('ICE3_ENGINE_NOT_READY', 'Camera is not configured');
    }
    return projectWorldPoint(this.camera, position, this.viewport);
  }

  getSelection(): readonly string[] {
    return this.interaction.getSelection();
  }

  queryScene(query?: ICESceneQuery): readonly ICESceneItem[] {
    this.assertActive();
    return this.scene ? collectSceneItems(this.scene, query) : Object.freeze([]);
  }

  findBySelectionId(selectionId: string): ICENode | undefined {
    const item = this.queryScene({ selectionIds: [selectionId], limit: 1 })[0];
    return item ? this.scene?.findByID(item.nodeId) : undefined;
  }

  raycast(ray: ICERay): ICESceneItem | undefined {
    this.assertActive();
    const node = this.scene ? raycastSceneNode(this.scene, ray) : undefined;
    return node ? this.queryScene({ ids: [node.id], limit: 1 })[0] : undefined;
  }

  setSelection(ids: readonly string[]): this {
    this.interaction.setSelection(ids);
    this.trigger('SELECTION_CHANGE', { selection: this.getSelection() });
    this.requestRender('selection-changed');
    return this;
  }

  async pick(point: ICEScreenPoint): Promise<ICENode | undefined> {
    const result = await this.samplePick(point);
    return result.kind === 'hit' ? result.node : undefined;
  }

  async pickItem(
    point: ICEScreenPoint,
  ): Promise<{ readonly item?: ICESceneItem }> {
    const node = await this.pick(point);
    if (!node) return Object.freeze({});
    const item = this.queryScene({
      selectionIds: [node.selectionId ?? node.id],
      limit: 1,
    })[0];
    return Object.freeze(item ? { item } : {});
  }

  async capture(): Promise<Blob> {
    this.assertActive();
    if (!this.backend.capture) {
      throw new ICEEngineError(
        'ICE3_CAPTURE_UNAVAILABLE',
        'ICE3_CAPTURE_UNAVAILABLE: the active renderer cannot capture pixels',
      );
    }
    return this.backend.capture();
  }

  getDiagnostics(): Readonly<ICEEngineDiagnostics> {
    return {
      frameId: this.frameId,
      fps: this.fps,
      cpuFrameTimeMs: this.cpuFrameTimeMs,
      backend: this.backend.capabilities,
      rendererSelection: this.rendererSelection,
      nodeCount: this.scene ? countNodes(this.scene) : 0,
      layerCount: this.layers.length,
      labelCount: this.layers.reduce(
        (total, layer) => total + layer.getLabels().length,
        0,
      ),
      dpr: this.dpr,
      canvas: {
        width: this.baseCanvas?.width ?? 0,
        height: this.baseCanvas?.height ?? 0,
      },
      viewport: { ...this.viewport },
      contextLossCount: this.contextLossCount,
      renderer: {
        drawCalls: this.backend.stats?.drawCalls ?? 0,
        renderedInstances: this.backend.stats?.renderedInstances ?? 0,
        renderedMeshes: this.backend.stats?.renderedMeshes ?? 0,
        renderedBatches: this.backend.stats?.renderedBatches ?? 0,
        instancingFallbacks: this.backend.stats?.instancingFallbacks ?? 0,
        gpuUploads: this.backend.stats?.gpuUploads ?? 0,
        gpuEvictions: this.backend.stats?.gpuEvictions ?? 0,
        gpuBytes: this.backend.stats?.gpuBytes ?? 0,
        instanceUploads: this.backend.stats?.instanceUploads ?? 0,
        instanceUploadBytes: this.backend.stats?.instanceUploadBytes ?? 0,
      },
      selectionCount: this.interaction.getSelection().length,
      lastPickTimeMs: this.lastPickTimeMs,
      ...(this.lastPickId ? { lastPickId: this.lastPickId } : {}),
      labels: this.layers.flatMap((layer) =>
        layer.getLabels().map((label) => ({
          id: label.id,
          layerId: layer.id,
          rect: label.getRect(),
        })),
      ),
      ...(this.lastDiagnostic ? { lastDiagnostic: this.lastDiagnostic } : {}),
    };
  }

  destroy(): void {
    if (this.state === 'destroyed') {
      return;
    }
    this.scheduler.cancelAll();
    this.renderPending = false;
    for (const layer of this.layers.splice(0)) {
      layer.dispose();
    }
    for (const remove of this.removeInputListeners.splice(0)) {
      remove();
    }
    this.backend.dispose();
    if (this.generatedOverlayCanvas) {
      this.overlayCanvas?.remove();
    }
    if (this.generatedBaseCanvas) {
      this.baseCanvas?.remove();
    }
    this.overlayCanvas = null;
    this.baseCanvas = null;
    this.host = null;
    this.scene = null;
    this.camera = null;
    this.pointerGestures.clear();
    this.state = 'destroyed';
    this.trigger('DESTROY');
    this.removeAllListeners();
  }

  resize(): this {
    this.assertActive();
    if (!this.host || !this.baseCanvas || !this.overlayCanvas) {
      return this;
    }
    const bounds = this.host.getBoundingClientRect();
    const width = Math.max(1, Math.round(bounds.width || this.host.clientWidth));
    const height = Math.max(1, Math.round(bounds.height || this.host.clientHeight));
    this.dpr = Math.min(window.devicePixelRatio || 1, this.maxPixelRatio);
    this.viewport = { x: 0, y: 0, width, height };
    this.backend.resize(this.viewport, this.dpr);
    this.overlayCanvas.width = Math.round(width * this.dpr);
    this.overlayCanvas.height = Math.round(height * this.dpr);
    this.overlayCanvas.style.width = `${width}px`;
    this.overlayCanvas.style.height = `${height}px`;
    this.trigger('RESIZE', { viewport: this.viewport, dpr: this.dpr });
    this.requestRender('resize');
    return this;
  }

  private configureTarget(target: HTMLElement): void {
    if (target instanceof HTMLCanvasElement) {
      this.baseCanvas = target;
      const parent = target.parentElement;
      if (!parent) {
        throw new ICEEngineError(
          'ICE3_INVALID_TARGET',
          'Canvas target must have a parent for the 2D layer',
        );
      }
      this.host = parent;
    } else {
      this.host = target;
      const canvas = document.createElement('canvas');
      canvas.dataset.layer = 'scene';
      this.baseCanvas = canvas;
      this.generatedBaseCanvas = true;
      target.appendChild(canvas);
    }

    if (getComputedStyle(this.host).position === 'static') {
      this.host.style.position = 'relative';
    }
    this.baseCanvas.style.position = 'absolute';
    this.baseCanvas.style.inset = '0';
    this.baseCanvas.style.width = '100%';
    this.baseCanvas.style.height = '100%';

    const overlay = document.createElement('canvas');
    overlay.dataset.layer = 'overlay';
    overlay.style.position = 'absolute';
    overlay.style.inset = '0';
    overlay.style.pointerEvents = 'auto';
    this.overlayCanvas = overlay;
    this.generatedOverlayCanvas = true;
    this.host.appendChild(overlay);
  }

  private renderFrame(): void {
    if (
      this.state !== 'running'
      || this.contextLost
      || !this.scene
      || !this.camera
    ) {
      return;
    }
    const startedAt = performance.now();
    this.trigger('BEFORE_RENDER');
    this.frameId += 1;
    this.backend.render({
      frameId: this.frameId,
      scene: this.scene,
      camera: this.camera,
      viewport: this.viewport,
      dpr: this.dpr,
      selection: this.interaction.getSelection(),
    });
    const instancingFallback = (
      this.backend.stats?.instancingFallbacks ?? 0
    ) > 0;
    if (instancingFallback && !this.instancingFallbackReported) {
      this.recordDiagnostic(
        'ICE3_RENDER_INSTANCING_FALLBACK',
        'Instance buffers are unavailable; repeated geometry uses individual draws',
        'warning',
      );
      this.instancingFallbackReported = true;
    } else if (!instancingFallback) {
      this.instancingFallbackReported = false;
    }
    if (this.overlayCanvas && this.layers.length > 0) {
      if (this.scene) {
        for (const layer of this.layers) {
          if (layer instanceof ICEWorldLayer) {
            layer.prepare(this.scene, (anchorId) => {
              const node = this.scene?.findByID(anchorId);
              if (!node) {
                this.recordDiagnostic(
                  'ICE3_UNKNOWN_ANCHOR',
                  `Unknown ICE label anchor: ${anchorId}`,
                );
                return undefined;
              }
              return this.project(node.getWorldPosition().toArray());
            });
          }
        }
      }
      this.layerPainter.paint(
        this.overlayCanvas,
        this.layers,
        this.viewport,
        this.dpr,
      );
    }
    this.cpuFrameTimeMs = performance.now() - startedAt;
    if (this.lastFrameAt) {
      const frameMs = startedAt - this.lastFrameAt;
      this.fps = frameMs > 0 ? 1000 / frameMs : 0;
    }
    this.lastFrameAt = startedAt;
    this.trigger('AFTER_RENDER');
  }

  private installInputEvents(): void {
    const overlay = this.overlayCanvas;
    if (!overlay) {
      return;
    }
    overlay.style.touchAction = 'none';

    const listen = <K extends keyof HTMLElementEventMap>(
      type: K,
      handler: (event: HTMLElementEventMap[K]) => void,
    ) => {
      overlay.addEventListener(type, handler as EventListener);
      this.removeInputListeners.push(() =>
        overlay.removeEventListener(type, handler as EventListener),
      );
    };
    const pointOf = (event: PointerEvent | WheelEvent) => {
      const bounds = overlay.getBoundingClientRect();
      return {
        x: event.clientX - bounds.left,
        y: event.clientY - bounds.top,
      };
    };

    listen('pointerdown', (event) => {
      overlay.setPointerCapture?.(event.pointerId);
      const point = pointOf(event);
      const target = this.inputRouter.pointerDown(point, event.pointerId);
      if (target && event.button === 0) {
        const multiplePointers = this.pointerGestures.size > 0;
        if (multiplePointers) {
          for (const gesture of this.pointerGestures.values()) {
            gesture.dragged = true;
          }
        }
        this.pointerGestures.set(event.pointerId, {
          start: { ...point },
          target,
          dragged: multiplePointers,
        });
      }
    });
    listen('pointermove', (event) => {
      const point = pointOf(event);
      const gesture = this.pointerGestures.get(event.pointerId);
      if (
        gesture
        && !isSelectionClick(gesture.start, point)
      ) {
        gesture.dragged = true;
      }
      this.inputRouter.pointerMove(point, event.pointerId);
    });
    listen('pointerup', async (event) => {
      const point = pointOf(event);
      const gesture = this.pointerGestures.get(event.pointerId);
      this.inputRouter.pointerUp(point, event.pointerId);
      this.pointerGestures.delete(event.pointerId);
      overlay.releasePointerCapture?.(event.pointerId);
      if (
        gesture
        && gesture.target.kind === 'scene'
        && !gesture.dragged
        && isSelectionClick(gesture.start, point)
      ) {
        const generation = ++this.pickGeneration;
        const result = await this.samplePick(point);
        if (
          generation !== this.pickGeneration
          || this.state === 'destroyed'
        ) {
          return;
        }
        const outcome: ICEPickOutcome = result.kind === 'hit'
          ? {
              kind: 'hit',
              id: result.selectionId,
            }
          : result;
        const nextSelection = selectionForOutcome(outcome);
        if (nextSelection !== undefined) {
          this.setSelection(nextSelection);
        }
      }
    });
    listen('pointercancel', (event) => {
      this.inputRouter.pointerCancel(event.pointerId);
      this.pointerGestures.delete(event.pointerId);
    });
    listen('wheel', (event) => {
      event.preventDefault();
      this.inputRouter.wheel(event.deltaY, pointOf(event), event.deltaMode);
    });

    const handleKey = (type: 'keydown' | 'keyup', event: KeyboardEvent): void => {
      const editing = type === 'keydown' && (
        isEditableTarget(event.target)
        || isEditableTarget(document.activeElement)
      );
      if (editing) {
        return;
      }
      if (type === 'keydown' && NAVIGATION_KEY_CODES.has(event.code)) {
        event.preventDefault();
      }
      const input: ICEKeyboardInputEvent = {
        type,
        code: event.code,
        key: event.key,
        repeat: event.repeat,
      };
      this.trigger(type === 'keydown' ? 'KEY_DOWN' : 'KEY_UP', {
        target: { kind: 'scene' },
        event: input,
      });
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      handleKey('keydown', event);
    };
    const handleKeyUp = (event: KeyboardEvent): void => {
      handleKey('keyup', event);
    };
    const handleBlur = (): void => {
      this.pointerGestures.clear();
      this.trigger('KEY_CANCEL');
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', handleBlur);
    this.removeInputListeners.push(() => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', handleBlur);
    });
  }

  private dispatchInput(target: ICEInputTarget, event: ICEInputEvent): void {
    const eventName = {
      pointerdown: 'POINTER_DOWN',
      pointermove: 'POINTER_MOVE',
      pointerup: 'POINTER_UP',
      pointercancel: 'POINTER_CANCEL',
      wheel: 'WHEEL',
    }[event.type];
    this.trigger(eventName, { target, event });
  }

  private async samplePick(point: ICEScreenPoint): Promise<ICEPickResult> {
    this.assertActive();
    if (!this.scene || !this.camera) {
      return { kind: 'empty' };
    }
    if (this.backend.capabilities.picking && this.backend.pick) {
      const startedAt = performance.now();
      try {
        const selectionId = await this.backend.pick({
          frameId: this.frameId,
          scene: this.scene,
          camera: this.camera,
          viewport: this.viewport,
          dpr: this.dpr,
          selection: this.interaction.getSelection(),
        }, point);
        this.lastPickId = selectionId;
        const node = selectionId
          ? findNodeForPickedSelectionId(this.scene, selectionId)
          : undefined;
        return node && selectionId
          ? { kind: 'hit', node, selectionId }
          : { kind: 'empty' };
      } catch (error) {
        this.recordDiagnostic(
          'ICE3_PICK_UNAVAILABLE',
          error instanceof Error ? error.message : String(error),
        );
        return { kind: 'error' };
      } finally {
        this.lastPickTimeMs = performance.now() - startedAt;
      }
    }
    const node = pickSceneNode(this.scene, this.camera, this.viewport, point);
    return node
      ? {
          kind: 'hit',
          node,
          selectionId: node instanceof ICEMesh ? node.selectionId : node.id,
        }
      : { kind: 'empty' };
  }

  private assertActive(): void {
    if (this.state === 'destroyed') {
      throw new ICEEngineError('ICE3_ENGINE_DESTROYED', 'ICE3 engine is destroyed');
    }
  }

  reportDiagnostic(
    code: string,
    message: string,
    severity: ICEDiagnostic['severity'] = 'error',
  ): this {
    this.assertActive();
    this.lastDiagnostic = { severity, code, message };
    this.trigger('DIAGNOSTIC', this.lastDiagnostic);
    return this;
  }

  private recordDiagnostic(
    code: string,
    message: string,
    severity: ICEDiagnostic['severity'] = 'error',
  ): void {
    this.reportDiagnostic(code, message, severity);
  }
}

const findNodeForPickedSelectionId = (
  node: ICENode,
  selectionId: string,
): ICENode | undefined => {
  if (node.selectionId === selectionId) {
    return node;
  }
  const semanticIds = (
    node as ICENode & { readonly semanticSelectionIds?: readonly string[] }
  ).semanticSelectionIds;
  if (semanticIds?.includes(selectionId)) {
    return node;
  }
  for (const child of node.children) {
    const found = findNodeForPickedSelectionId(child, selectionId);
    if (found) return found;
  }
  return undefined;
};

const countNodes = (node: ICENode): number =>
  1 + node.children.reduce((total, child) => total + countNodes(child), 0);

const isEditableTarget = (target: EventTarget | null): boolean =>
  target instanceof Element
  && target.closest(
    'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
  ) !== null;
