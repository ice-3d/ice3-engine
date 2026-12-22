# ICE3 Engine 开发与故障处理

> Document ID: ICE3-ENG-GUIDE-003
>
> Status: Active
>
> Owner: ICE3 Engine maintainers

## 1. 目标结果

在保持仓库架构、测试和 Diagnostic 门禁完整的前提下修改 Engine 行为。

## 2. 开发流程

```bash
nvm use
npm install
npm run typecheck
npm test
npm run test:e2e
npm run verify
```

合入 `main` 前运行完整门禁。Browser test 覆盖 Chromium 和 WebKit，并自行启动 example
server。

## 3. 常见失败

| Diagnostic 或现象 | 处理 |
|---|---|
| `ICE3_ASSET_PROFILE_UNSUPPORTED` | 使用 Studio `build` 或 `import` 重新生成并校验 Prepared profile |
| `ICE3_ASSET_CONTRACT_MISSING` | 使用带 collaboration contract 的当前 Asset |
| `ICE3_TILESET_UNSUPPORTED` | 使用显式 children、local Cartesian Bounds、relative content 和 `REPLACE` refinement |
| `ICE3_RENDERER_UNSUPPORTED` | 使用支持 WebGL2 的 browser 和 device |
| `ICE3_WEBGPU_UNAVAILABLE` | 仅显式 WebGPU 会触发；检查 Device 或 Pipeline 初始化条件 |
| `ICE3_RENDERER_ASYNC_REQUIRED` | 将同步 `init()` 改为 `await initAsync()` |
| `ICE3_RENDERER_OPTIMIZATION_UNAVAILABLE` | 可选 Storage、Bundle 或 Compute 层已降级；功能仍可用，按性能目标检查 warning details |
| `ICE3_ORBIT_OPTIONS_INVALID` | 检查 `minDistance`、`maxDistance`、旋转/缩放速度和拖拽阈值是否合法；`maxDistance` 不得小于当前 camera-target 距离 |
| Context loss 后反复空白帧 | 等待 context restoration，并检查 Renderer Diagnostic |
| 本地缺少大型 M1 Asset | 使用 Studio `export tileset` 或 `partition` 生成；source 和 prepared intermediate 已被忽略 |

## 4. 调试规则

- 使用公开 API 复现行为，不通过私有 source import 测试。
- 使用稳定 Diagnostic code，不依赖 message text。
- 调整 residency budget 前检查 GPU upload 和 eviction counter。
- Camera focus 动画结束并重建 `ICEOrbitController` 时，复用同一组显式 distance 和速度
  参数；不要依赖新 camera pose 推导新的缩放范围。检查拖拽问题时，同时区分
  `dragThresholdPixels`、`rotationRadiansPerPixel` 和 Renderer 的 selection click
  threshold，它们服务不同阶段，不能互相替代。
- 检查实例数据是否重复上传时读取 `renderer.instanceUploads` 与
  `renderer.instanceUploadBytes`。静态批次首帧后应为 0；变化的批次只应提交变化范围。
  零上传不代表零 draw call，也不能代替 Scene revision 或像素验证。
- **实例不透明度会决定整批走哪条通道。** 一个实例批里只要有一帧 `opacity < 0.999`，整批就会被
  放进混合通道（`blend` 开、`depthMask(false)`）；`collectInstanceBatches` 因此按不透明度把同一
  (geometry, material) 分组成不透明批与 `:fade` 淡出批，避免不透明兄弟实例在无深度写入的混合通道里
  变成内翻/透视。新增逐实例淡入淡出时不要绕过这个分桶，也不要把半透明材质当作淡出手段。
- **实例缓存条目与几何绑定。** `WebGL2InstanceCache` 的 entry 记录批量 `geometry`，同一 batch id
  命中但几何已换（如对象池槽位换模型）时会删除旧 entry 并重建 VAO；不要只按 id 复用顶点缓冲。
- 检查实例数据是否重复上传时读取 `renderer.instanceUploads` 与
- WebGPU 和 WebGL2 性能比较使用 `npm run benchmark:renderers`；不要以单机结果声明通用性能结论。
- Benchmark 的 `Collect`、`Prepare`、`Encode` 和 `Submit` 列分别表示 Scene 收集、
  上传准备、命令编码和队列提交；以中位数和 p95 一起判断回归。
- GPU timing 为 `n/a` 表示当前设备未提供合法 timestamp 或 Resolve/Map 失败；不要把
  CPU 时间或帧间隔当成 GPU 时间。
- 仅测量单个规模不足以决定优化层：使用
  `npm run benchmark:renderers -- --scenarios culling-20k,instanced-50k --repetitions 5`
  比较路径，并用同一硬件、相同参数重复运行。
- Refine Tileset 时保留原 visible coverage。
- 不得引入 Runtime source conversion 来绕过 Asset failure。
- **`drawCalls` 不能用来判断「这次改动画出来了没有」。** 几何与材质共享的网格走实例化
  路径，加减一两个实例不增加 draw call。证明运行期改动生效，只有两条路：断言渲染输入
  （`collectRenderables`/`collectInstanceBatches` 产出的世界矩阵），或读像素。
  `packages/renderer/tests/SceneMutation.test.ts` 锁住前者的契约。
- **像素级断言只能在 headed 下做。** 同一相机、同一场景、连续两帧：真实 GPU 逐字节
  相同（差异 0 像素），headless Chromium 的软件光栅器实测有约 2.5 万像素差异（1024×768，
  MSAA 4×，最大通道差 158）。软件路径下这个抖动量级大于「移动一个格子」的真实变化，
  任何像素比较都会被淹掉。headless 适合断言「不空白/不报错」，不适合断言「变了多少」。

## 5. 关联文档

- `ICE3-ENG-REF-001` — [Diagnostic](../diagnostics.md)
- `ICE3-ENG-ADR-001` — [公开 facade 与 package 边界](../decisions/0001-public-facade-and-package-boundaries.md)
- `ICE3-DOC-ADR-002` — [Offline open asset pipeline](https://github.com/ice-3d/ice3-doc/blob/main/docs/decisions/0002-offline-open-asset-pipeline.md)
