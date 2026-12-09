# MOBA-Like 积压分支法医级审计与高价值补丁提纯台账（2026-12-08）

- **审计基线**：`origin/main` @ `85793fe872c98ec9e2343cd6e0d1cf43b8fcede3`（`Clarify the two rendering recovery messages`）
- **审计范围**：远端全部 30 条 `origin/b/*` 分支 + 43 条关联分支（23 条 `origin/dot-b/*`、16 条 `origin/relay/*`、2 条 `origin/claude/*`、1 条 `origin/codex/*`、1 条 `origin/task/*`）
- **铁律与锁定边界验证**：
  - `default-source-manifest.json` 锁定的 56 个 `default-src/**` 运行时文件、213 个 `sharedAssets` 资产文件及 `legacy-v10.html` SHA-256 保持 **0 字节改动**；
  - 完整保留 `85793fe8` 的两条渲染恢复提示文案（`3D is unavailable. The match can continue in 2D.` 与 `Some visual settings could not load. The match can continue with fallback rendering.`）；
  - `tools/check-gold-event-compatibility.ts --ticks 3600 --seed 1` 在全部 8 个内容版本（`v1, v2, v7, v8, v9, v10, v11, v12`）上逐 tick 状态哈希、序列化状态与历史呈现事件 **100% 一致**。

---

## 一、全部 30 条 `origin/b/*` 分支法医级处置台账

| # | 分支名 | Tip SHA | Merge-Base (`main`) | 与 `main` 拓扑差异 (`ahead/behind`) | 处置结论 | 技术依据与审计详情 |
|---:|---|---|---|---|---|---|
| 01 | `origin/b/camera-hold-follow-20261102` | `cb81877` (`cb818773`) | `dea84c4f` | `+1 / -49`（10 files, `+132/-22`） | **已吸收（保留 `main` 等价实现）** | Opt-in 按住跟随自由视角（`?camera=hold-follow-v1`、`src/render/camera-follow.ts`）已通过提交 `d563b78` 合入 `main`，且现有 `tests/client/camera-follow.test.ts` 与 `keyboard-client.test.ts` 全量覆盖。 |
| 02 | `origin/b/integrated-feel-20261102` | `7a2234e` (`7a2234e7`) | `dea84c4f` | `+3 / -49`（18 files, `+395/-42`） | **已吸收 + 本轮修复音频解锁竞态** | 合并 `cb81877` 与 `3b8275c` 的联合候选，功能已由 `d563b78` 合入 `main`；但其中 `src/audio/battle.ts` 的 `Promise.all` 在 Node 22 下遇 `skill-q.ogg` 404 会提前短路，导致 `cast.ogg` 未完成解码入表。本轮已提纯修复为并发请求、按基础四音色优先顺序 `await`。 |
| 03 | `origin/b/moba-asset-viewer` | `73b3291` (`73b32915`) | `73b32915` | `+0 / -111`（`main` 祖先） | **已合入 `main`（归档）** | Tip 即为 `main` 历史祖先提交（WebGL 初始化失败时禁用独立角色预览控件），无未合入差异。 |
| 04 | `origin/b/moba-assets-integration` | `99f3426` (`99f34262`) | `99f34262` | `+0 / -118`（`main` 祖先） | **已合入 `main`（归档）** | Tip 即为 `main` 历史祖先提交（资产校验管线与本地检查输出隔离），无未合入差异。 |
| 05 | `origin/b/moba-basic-attack-cycle-v11` | `003884b` (`003884b2`) | `9311f43e` | `+2 / -68`（25 files, `+1007/-68`） | **已吸收（保留 `main` 等价实现）** | `v11` 可取消普攻前摇/飞行/命中周期（`e829968`）与 Veyra Q 能量边缘呈现（`003884b`）已由 `9df6192` 合入并在 `0a1d60b` 升为默认。 |
| 06 | `origin/b/moba-battle-quality-candidate` | `e8c94f6` (`e8c94f6c`) | `e8c94f6c` | `+0 / -82`（`main` 祖先） | **已合入 `main`（归档）** | Tip 即为 `main` 历史祖先提交（跨重开复用有界音频下载缓存与地面接缝修正），`audio-lifetime.test.ts` 已持续守护。 |
| 07 | `origin/b/moba-browser-smoke-candidate` | `4520ff9` (`4520ff9d`) | `c6b38d6d` | `+1 / -108`（35 files, `+1633/-58`） | **已吸收（已被 `d32f5d9` 取代）** | 初版 Three.js 客户端与严格浏览器 smoke 冻结分支，已通过 `d32f5d9`（`v8` 整合客户端）合入 `main` 并演进至 `v11/v12`。 |
| 08 | `origin/b/moba-capture-mode-20261027` | `c3b6f23` (`c3b6f237`) | `9311f43e` | `+3 / -68`（42 files, `+1623/-73`） | **已吸收（已被后续截图链取代）** | 隔离式基地至外塔固定镜头采集原型，后续被 `baecaf5` / `8ac7340` 扩展并随 `9df6192` 合入 `main`。 |
| 09 | `origin/b/moba-cloud-capture-controls-20261027` | `baecaf5` (`baecaf56`) | `9311f43e` | `+4 / -68`（77 files, `+4508/-82`） | **已吸收（保留 `main` 等价实现）** | 云端确定性 `capture.html` 控制器与双画布证据机制，已随 `9df6192` / `7710c4a` 合入 `main`（含 `capture-client.test.ts` 与 `capture-controls.test.ts`）。 |
| 10 | `origin/b/moba-content-set-siege-20261027` | `cca9c5d` (`cca9c5da`) | `9311f43e` | `+3 / -68`（55 files, `+3480/-77`） | **已吸收（保留 `main` 等价实现）** | 内容标准集与独立骨骼攻城车 GLB，已随 `9df6192` 合入 `main` 并被 `default-source-manifest.json` 锁定保护。 |
| 11 | `origin/b/moba-effects-consumer-candidate` | `c03bb87` (`c03bb874`) | `c6b38d6d` | `+2 / -108`（38 files, `+1826/-58`） | **已吸收（已被 `d32f5d9` 取代）** | 权威技能特效快照消费原型，已在 `d32f5d9` 完整合入 `main`（`src/render/effects.ts`、`tests/client/effects.test.ts`）。 |
| 12 | `origin/b/moba-event-animation` | `48faed4` (`48faed41`) | `48faed41` | `+0 / -89`（`main` 祖先） | **已合入 `main`（归档）** | Tip 即为 `main` 历史祖先提交（消费权威事件驱动分层动作源），无未合入差异。 |
| 13 | `origin/b/moba-hero-reactions` | `97a29a5` (`97a29a58`) | `97a29a58` | `+0 / -91`（`main` 祖先） | **已合入 `main`（归档）** | Tip 即为 `main` 历史祖先提交（受击/死亡表现事件接缝），无未合入差异。 |
| 14 | `origin/b/moba-hero-selection` | `083183c` (`083183c2`) | `083183c2` | `+0 / -84`（`main` 祖先） | **已合入 `main`（归档）** | Tip 即为 `main` 历史祖先提交（数据目录驱动的下一局英雄选择与重开/技能回归），`hero-selection.test.ts` 已在 `main` 全绿运行。 |
| 15 | `origin/b/moba-lighting-layer-20261027` | `38f36d1` (`38f36d14`) | `9311f43e` | `+6 / -68`（87 files, `+5060/-112`） | **丢弃（盲评否决的 HDR 实验残渣）** | 分支末端提交 `38f36d1`（`Reject lighting candidate after same-frame GPU blind review`）明确记录同帧 GPU 盲评不通过；且引入 1.43 MB `kloppenheim_03_puresky_1k.hdr` 与高开销辐射度采样，后续已被 `main` 的 `forest-light-v1`（`83bc976`）取代。 |
| 16 | `origin/b/moba-live-anchor-candidate` | `9f663b1` (`9f663b11`) | `c6b38d6d` | `+1 / -108`（6 files, `+48/-10`） | **已吸收（已被 `5fe326a` 合入）** | `v7` 存活防御塔锚点修复候选，已通过 `5fe326a` 合入 `main`（`tests/live-anchor.test.ts`）。 |
| 17 | `origin/b/moba-loader-lifecycle` | `c1de479` (`c1de4793`) | `c1de4793` | `+0 / -103`（`main` 祖先） | **已合入 `main`（归档）** | Tip 即为 `main` 历史祖先提交（资源消费取消与迟到结果释放基础），无未合入差异。 |
| 18 | `origin/b/moba-playable-integrated-v8` | `d32f5d9` (`d32f5d90`) | `d32f5d90` | `+0 / -101`（`main` 祖先） | **已合入 `main`（归档）** | Tip 即为 `main` 历史祖先提交（`v8` 可玩客户端整合里程碑），无未合入差异。 |
| 19 | `origin/b/moba-presentation-adapter` | `c6b38d6` (`c6b38d6d`) | `c6b38d6d` | `+0 / -108`（`main` 祖先） | **已合入 `main`（归档）** | Tip 即为 `main` 历史祖先提交（不可变快照端点插值呈现适配器），无未合入差异。 |
| 20 | `origin/b/moba-projectile-icon` | `641cf16` (`641cf162`) | `641cf162` | `+0 / -88`（`main` 祖先） | **已合入 `main`（归档）** | Tip 即为 `main` 历史祖先提交（方向性投射物 HUD 语义图标），无未合入差异。 |
| 21 | `origin/b/moba-recovery-candidate` | `a96956c` (`a96956c9`) | `49c36a14` | `+1 / -112`（7 files, `+113/-12`） | **丢弃（未达标 AI 参数实验）** | 提交说明明确记录 `difficulty target fails at 74 percent` 且篡改旧版 AI 策略，违背版本哈希稳定原则，后续已被版本化的 `v7/v8` AI 演进取代。 |
| 22 | `origin/b/moba-resource-sharing` | `0843444` (`0843444a`) | `0843444a` | `+0 / -105`（`main` 祖先） | **已合入 `main`（归档）** | Tip 即为 `main` 历史祖先提交（等价骨骼/材质共享与显式 CPU 资源预算），无未合入差异。 |
| 23 | `origin/b/moba-skill-icons` | `f3b954c` (`f3b954c8`) | `f3b954c8` | `+0 / -119`（`main` 祖先） | **已合入 `main`（归档）** | Tip 即为 `main` 历史祖先提交（可编辑语义技能图标及暗色主题导出），已被 `default-source-manifest.json` 锁定保护。 |
| 24 | `origin/b/moba-skin-bounds` | `4822f31` (`4822f313`) | `4822f313` | `+0 / -102`（`main` 祖先） | **已合入 `main`（归档）** | Tip 即为 `main` 历史祖先提交（蒙皮英雄视锥可见性与射线拾取实时姿态包围盒刷新），无未合入差异。 |
| 25 | `origin/b/moba-stylized-diffuse-20261027` | `8ac7340` (`8ac7340c`) | `9311f43e` | `+5 / -68`（80 files, `+5105/-103`） | **已吸收（保留 `main` 等价实现）** | `stylized-diffuse` 漫反射风格与渲染器生命周期管理已随 `9df6192` 合入 `main`（`src/render/lighting-style.ts`、`lighting-style.test.ts`）。 |
| 26 | `origin/b/moba-targeting-preview` | `35c82ed` (`35c82ed1`) | `35c82ed1` | `+0 / -94`（`main` 祖先） | **已合入 `main`（归档）** | Tip 即为 `main` 历史祖先提交（Q/E 瞄准几何预览与 `Escape` 取消），本轮进一步在 `controls.ts` 补齐失焦/阵亡/终局的瞄准文字条件撤回。 |
| 27 | `origin/b/moba-terrain-composition` | `56f8e78` (`56f8e787`) | `9311f43e` | `+1 / -68`（17 files, `+240/-11`） | **已吸收 + 本轮增强 `AbortSignal`** | 连续地形分区与 `earth/forest-albedo.webp` 贴图对已由 `9df6192` 合入 `main`；本轮吸收 `aa2acf1` 为 `src/render/terrain-textures.ts` 补齐 `AbortSignal` 中途快速中止。 |
| 28 | `origin/b/moba-unit-phase-v9` | `a244beb` (`a244bebc`) | `a244bebc` | `+0 / -100`（`main` 祖先） | **已合入 `main`（归档）** | Tip 即为 `main` 历史祖先提交（`v9` 分阶段单位结算与旧版回放兼容），无未合入差异。 |
| 29 | `origin/b/player-menu-clean-20261112` | `1574983` (`15749837`) | `da56173c` | `+1 / -18`（4 files, `+28/-3`） | **提纯吸收（保留 `85793fe` 恢复文案）** | `index.html` 的导航清理已在 `main`（`79bdb57`/`fa3076f`）生效，而 `1574983` 中对 `src/client.ts` 的旧版恢复提示已被 `main` `85793fe` 更精准的双分支文案取代。本轮提纯吸收 `candidate.html` 清理（移除 `<nav aria-label="Game versions">`、为 `#diagnostics` 添加 `hidden`）并新增适配 `85793fe` 文案的 `tests/client/player-entry-clean.test.ts`。 |
| 30 | `origin/b/skill-audio-semantics-20261102` | `3b8275c` (`3b8275cd`) | `dea84c4f` | `+1 / -49`（8 files, `+228/-18`） | **已吸收 + 本轮修复 Node 22 `unlock()` 缺陷** | `skill-q.ogg` / `skill-w.ogg` 独立释放音色已由 `d563b78` 合入 `main`；本轮修复 `src/audio/battle.ts` 在 Node 22 下因 `Promise.all` 遇 `skill-q.ogg` 404 提前拒绝导致 `cast.ogg` 兜底解码未完成的竞态，使 `tests/client/audio-skill.test.ts` 恢复 100% 通过。 |

---

## 二、关联 `origin/dot-b/*`、`origin/relay/*` 及其他重点分支处置台账

### 2.1 核心提纯来源分支（`dot-b/*` 与 `relay/*`）

| 分支名 | Tip SHA | 与 `main` 差异 | 处置结论 | 提纯与剥离细节 |
|---|---|---|---|---|
| `origin/dot-b/clear-stale-command-receipt-20261107` | `01a1890` (`01a18901`) | `+21 / -22`（mb `aade37ca`） | **核心补丁提纯吸收，实验资产剥离** | **提纯吸收**：① `332cbfe` + `c967c1b` + `886726b` + `f4c8857`：失焦/隐藏/设置/Stop/自身技能/阵亡/终局时的瞄准提示与未步进队列回执条件撤回、队列满载准入保护；② `4751337` + `9a06ba2`：`v12` `commandBufferDiscarded`（`stunned` / `stop` / `rejected` 释放复验失败）匹配撤回过期 `Command queued.` 回执、同帧 `Stop` 后重发同值指令所有权保护、`battleCue` 静音守卫及 `tests/client/buffer-discard-feedback.test.ts`，且保持 `src/sim/**` 与 `tools/check-gold-event-compatibility.ts` 8 版本状态哈希零偏移；③ `6728df0` + `aa2acf1`：`src/render/world.ts` 与 `src/render/terrain-textures.ts` 全加载边界 `AbortSignal` 快速截断。<br>**剥离丢弃**：`486574e`/`b43428d`/`2504411` 未经视觉验收的 Blender 4.3.2 Morrow 荆棘法器网格替换与触碰 `default-source-manifest.json` 的实验提交。 |
| `origin/dot-b/playable-backlog-20261028`（含 `e2fdf2d`） | `935bf8e` / `e2fdf2d` | `935bf8e` 已合入；`e2fdf2d` 位于 `9df6192` 历史链 | **提纯补齐 `isInputElement` 子节点保护** | `main` 当前 `src/input/commands.ts` 的 `isInputElement` 缺少 `'A'` 标签与 `.closest('input,textarea,select,button,summary,a[href],[contenteditable="true"]')`，导致按钮/摘要/链接内部子元素触发按键时未被识别为原生控件。本轮已无损提纯补齐，且保持纯 Node 环境无 DOM 全局依赖。 |
| `origin/relay/b-moba-gold-hud-20261106` | `4d8408b` (`4d8408bb`) | `+1 / -32`（mb `7e1986f1`） | **提纯吸收 `src/ui/gold-receipt.ts`** | 完整提纯权威 `goldAwarded` 呈现事件消费器 `src/ui/gold-receipt.ts`（单调 `tick:ordinal` 游标去重、仅限当前玩家正向奖励、同 tick 合并与多原因汇总、2 秒模拟时间有效期、跨重开 `reset()`）。 |
| `origin/relay/b-moba-equipment-icons-20261104` | `ed105e5` (`ed105e5e`) | `+1 / -38`（mb `b489ed38`） | **提纯几何至 `src/ui/equipment-icons.ts`，淘汰全局路径残渣** | 原分支 `asset-pipeline/equipment-icons/export.mjs` 通过 `execSync('npm root -g')` 查找宿主机全局安装的 `@napi-rs/canvas`（附带于 `mermaid-cli`）及 `EQUIPMENT_ICONS_CANVAS` 环境变量，属于典型本机全局路径耦合残渣。本轮将其原创的 3 件装备（`sunsteel_blade`、`warden_plate`、`wayfarer_boots`）64×64 无字 SVG 矢量几何与 `dark`/`bright` 双主题导出资产完整吸收至 `asset-pipeline/equipment-icons/exported/`，并通过零外部依赖模块 `src/ui/equipment-icons.ts` 接入 HUD 商店按钮（彻底剔除 `export.mjs`/`test_export.mjs` 宿主机全局依赖残渣）。 |

### 2.2 明确淘汰的负优化、光污染与环境耦合分支

| 分支名 | Tip SHA | 与 `main` 差异 | 处置结论 | 淘汰技术依据 |
|---|---|---|---|---|
| `origin/claude/look-guide-20261114` | `78ae70f` (`78ae70fd`) | `+1 / -15`（mb `79bdb574`） | **丢弃（体积光污染 + 破坏帧率 + 破坏单测）** | 引入 `src/render/volumetric-light.ts`，每帧额外执行一次全场景深度渲染通道（严重拖累帧率），在俯视角镜头下呈灰色矩形板状体积光污染，抹除红方防御塔阵营色并导致 `capture-world.test.ts` 6 项测试崩溃。其有效森林场景部分已由 `0161fd2` / `fa3076f` 剔除体积光后干净合入 `main`。 |
| `origin/dot-b/forest-verge-1113` | `7f7e057` (`7f7e0576`) | `+2 / -16`（mb `cb025e89`） | **丢弃（已被 `forest-lane-v1` 取代）** | 早期实验性林缘布景与持续程序化环境底噪音频（`src/audio/forest.ts`），未经真实浏览器听感验收且与 `main` 已升格的 `scene=forest-lane-v1` 重叠冲突。 |
| `origin/dot-b/forest-on-quiet-1113` | `4bc44ca` (`4bc44caa`) | `+3 / -15`（mb `79bdb574`） | **丢弃（已被 `4f564e3` 取代）** | 针对 `forest-verge` 的材质回退试验；`main` 已在 `4f564e3`（`forest-lane-v1: keep healthy materials when the scene candidate fails`）原生实现健康材质保留。 |
| `origin/dot-b/hero-motion-review-20261111` | `486574e` (`486574e8`) | `+15 / -22`（mb `aade37ca`） | **丢弃（未验收 Blender 网格替换）** | 为 `clear-stale-command-receipt-20261107` 的前序子集，末端包含依赖本地 Blender 4.3.2 的 Morrow 武器网格替换候选（状态为 `source-candidate-not-visually-accepted`）。 |
| `origin/dot-b/death-existing-combat-trial-20261106` | `90d4fad` (`90d4fad0`) | `+5 / -32`（mb `7e1986f1`） | **已被提纯吸收取代** | `clear-stale-command-receipt-20261107` 的早期中间分支，有效瞄准撤回与金币回执已在本轮完整提纯。 |
| `origin/dot-b/environment-material-family-20261028` | `e0d481b` (`e0d481b8`) | `+5 / -66`（mb `f2a1ce38`） | **丢弃（已被 `quiet-family-v1` 取代）** | 早期 PNG 环境贴图试验，后续已演化为 `main` 默认采用的 `quiet-family-v1`（`0811894` / `79bdb57`）。 |
| `origin/dot-b/moba-ai-pair-game-sample-20261030` | `b5358fa` (`b5358fae`) | `+1 / -51`（mb `0a1d60b1`） | **丢弃（已被 `quiet-family-v1` 取代）** | 单塔局部 AI 石材/泥土材质采样试验，已被全图 `quiet-family-v1` 正式方案取代。 |
| `origin/dot-b/moba-ai-texture-pair-20261030` | `e95d9e4` (`e95d9e40`) | `+1 / -52`（mb `27a40bed`） | **丢弃（已被 `quiet-family-v1` 取代）** | 固定机位审阅用 AI 纹理样张仓库快照，非运行时功能。 |
| `origin/dot-b/moba-stonework-refinement-20261030` | `e2f92b4` (`e2f92b45`) | `+1 / -51`（mb `0a1d60b1`） | **丢弃（已被 `quiet-stone.ts` 取代）** | 建筑石材拆分实验 GLB，后续 `main` 已采用零新 GLB 的非破坏式三角面遮罩方案 `quiet-buildings.ts` / `quiet-stone.ts`。 |
| `origin/dot-b/tower-standards-20261029` | `b768733` (`b7687337`) | `+1 / -59`（mb `261034a7`） | **丢弃（已被生产标准集取代）** | 早期 `?standards=tower-standards` 独立导出试验，`main` 已有统一的 `src/capture/content-standards.ts`。 |
| `origin/dot-b/moba-feel-frame-evidence-20261029` | `e566537` (`e5665378`) | `+1 / -55`（mb `90355af6`） | **丢弃（已被 `tools/measure-feel.ts` 取代）** | 早期逐帧录制取证脚手架，`main` 已采用确定性的 `tools/measure-feel.ts` 与 `queued-skills-sequence.test.ts`。 |
| `origin/dot-b/match-guide-content-20261028` | `cdbf903` (`cdbf9033`) | `+1 / -68`（mb `9311f43e`） | **暂不越界合入（基于旧 `v10` HUD 结构）** | 基于 `v10` 旧版 `index.html` 与单入口 `client.ts` 的 `?match-guide=v1` 面板，直接合入会改动 `index.html`/`src/ui/hud.ts`/`src/client.ts` 跨边界文件；保留其目录公式供 HUD 演进参考。 |
| `origin/relay/b-openweight-3d-001` | `21dd59e` (`21dd59ee`) | `+6 / -74`（mb `69d1588e`） | **丢弃（本机 CUDA/权重阻塞脚手架）** | TripoSG/TripoSR 离线岩石生成脚本，依赖宿主机 MSVC 14.44、CUDA 12.8、未下载的 HuggingFace 权重及 CC BY-NC `diso` 补丁，从未完成一次推理。 |

### 2.3 已合入 `main` 或纯证据归档的其余 26 条关联分支

- **直接为 `main` 历史祖先（`ahead = 0`，共 13 条）**：
  - `origin/claude/look-guide-gated-20261115` (`fa3076f`)
  - `origin/dot-b/command-envelopes-20261029` (`9777b84`)
  - `origin/dot-b/moba-audio-critical-20261030` (`dea84c4`)
  - `origin/dot-b/moba-command-buffer-20261029` (`8fcab37`)
  - `origin/dot-b/moba-default-promotion-20261030` (`0a1d60b`)
  - `origin/dot-b/moba-lighting-layer-20261029` (`27a40be`)
  - `origin/dot-b/playable-backlog-20261028` (`935bf8e`)
  - `origin/dot-b/tmp/20261026-moba-asset-preflight` (`c66f250`)
  - `origin/relay/b-moba-backlog-smoke-20261028` (`323009c`)
  - `origin/relay/b-moba-gold-event-20261103` (`a295da7`)
  - `origin/relay/b-moba-simulation-001` (`e6fed44`)
  - `origin/relay/b-moba-ui-event-cues-20261104` (`0b3d85d`)
  - `origin/relay/b-moba-veyra-death-contact-20261104` (`cd5369a`)
  - `origin/relay/b-pipe-icon-lf-20261106` (`5267080`)
- **功能已通过等价提交合入 `main`（共 7 条）**：
  - `origin/codex/fixed-capture-20261103` (`1b6c6fc`) -> 已随 `7710c4a` 合入 `main`
  - `origin/dot-b/keybinding-source-20261027` (`01e9568`) -> 已随 `9df6192` 合入 `main`
  - `origin/dot-b/keybinding-settings-20261027` (`89f0831`) -> 已随 `9df6192` 合入 `main`
  - `origin/dot-b/moba-stable-asset-order-20261027` (`3f89df2`) -> 已随 `9df6192` 合入 `main`（`battle-assets-order.test.ts`）
  - `origin/relay/b-moba-hero-clip-consumer-20261106` (`43af65e`) -> 已随 `6750585` 合入 `main`（`veyra-contact-consumer.test.ts`）
  - `origin/relay/b-moba-queued-skills-20261106` (`50fda56`) -> 已随 `fc1657a` 合入 `main`（`queued-skills-sequence.test.ts`）
  - `origin/task/moba-local-resume-1027` (`ea7a064`) -> 已随 `9df6192` / `0d7a867` 合入 `main`（`save-lifecycle.test.ts`）
- **纯历史截图/进程日志证据归档分支（不含生产代码改进，丢弃免合入以防二进制膨胀，共 5 条）**：
  - `origin/relay/b-moba-command-envelope-smoke-20261029` (`395687d`)
  - `origin/relay/b-moba-diffuse-gpu-001` (`f533d6f`)
  - `origin/relay/b-moba-fixed-capture-20261105` (`774ba28`)
  - `origin/relay/b-moba-headless-gpu-001` (`3fce7a9`)
  - `origin/relay/b-moba-quiet-pair-20261112` (`b03b7c2`，含 139 个历史 PNG/SHA 补录文件，核心结论已由 `cb025e8` 合入 `main`）
  - `origin/relay/b-moba-tower-standards-smoke-20261029` (`bed1d2c`)

---

## 三、本轮提纯补丁架构与 8 版本状态哈希兼容性证明

### 3.1 零越界双向兼容设计
1. **`src/audio/battle.ts`**：
   - `unlock()` 先并发启动全部基础四音色（`swing`/`cast`/`hit`/`shield`）及 `critical-v1` 下的 `skill-q`/`skill-w` 请求并同步挂载 `.catch(()=>{})` 抑制未捕获拒绝警告，随后先按顺序等待基础四音色全部解码落表，再等待可选技能音色。当 `skill-q.ogg` 返回 404 时，`cast.ogg` 已可靠就绪并完成回退发声，彻底修复 Node 22 下 `tests/client/audio-skill.test.ts` 的竞态失败。
   - `battleCue()` 显式忽略 `commandBufferDiscarded` 事件，不产生任何伪造音效。
2. **`src/input/commands.ts` & `src/input/controls.ts`**：
   - `isInputElement()` 扩展支持 `'A'` 与 `.closest('input,textarea,select,button,summary,a[href],[contenteditable="true"]')`，保护原生按钮/摘要/链接及其内部子节点键盘激活不被游戏热键拦截。
   - `createControls()` 完整实现：失焦（`blur`）、页面隐藏（`visibilitychange`）、焦点移入原生控件（`focusin`）、打开改键设置（`setEnabled(false)`）、`Stop`、自身施法、英雄阵亡与对局结束时的未确认瞄准提示条件撤回；步进前丢弃队列的 `discardQueued(commands)` 回执撤回；以及 `v12` 下眩晕（`stunned`）、`Stop`（含同帧 `Stop` 后重发同值指令的所有权保留）与释放复验失败（`rejected`，如目标提前阵亡 `targetDead`）的过期 `Command queued.` 回执撤回。
   - **零模拟状态侵入**：同时兼容权威 `commandBufferDiscarded` 事件流与纯 `Snapshot` 零侵入 `v12` 缓冲生命周期追踪，保持 `src/sim/**` 与存档指纹 `SAVE_COMPATIBILITY_ID` 零变动。
3. **`src/render/terrain-textures.ts` & `src/render/world.ts`**：
   - 在 `createWorld()` 的每一个异步资产获取边界（`loadBattleAssets`、`loadCombatTextures`、`loadQuietFamily`、`loadTerrainTextures`、`statusTexture`）先登记资源所有权再执行 `alive()` 检查，并将 `signal` 传入 `loadTerrainTextures(signal)`，一旦中途取消立即释放已达纹理并阻断后续 `forest-albedo.webp` / `control.svg` 请求。
4. **`candidate.html` & `tests/client/player-entry-clean.test.ts`**：
   - 移除 `candidate.html` 页脚开发版 `<nav aria-label="Game versions">`，为 `<details id="diagnostics">` 添加 `hidden` 属性，保留机器可读 `#debug-state` 与 `85793fe` 渲染恢复提示文案。
5. **`src/ui/gold-receipt.ts` & `src/ui/equipment-icons.ts`**：
   - 提供零外部依赖的玩家金币奖励回执状态机与三件装备原创 64×64 SVG 双主题（`dark`/`bright`）图标视图模型，供 HUD 面板直接接入。

### 3.2 `tools/check-gold-event-compatibility.ts --ticks 3600 --seed 1` 实测哈希回执

| `contentVersion` | `ticks` | `botInputsMatch` | `stateHashesMatch` | `serializedStatesMatch` | `legacyEventsMatch` | `finalHash` |
|---:|---:|---|---|---|---|---|
| `1` | 3600 | `true` | `true` | `true` | `true` | `03181b090d29d442` |
| `2` | 3600 | `true` | `true` | `true` | `true` | `3ea8221e51dbd1ff` |
| `7` | 3600 | `true` | `true` | `true` | `true` | `3ea8221e51dbd1ff` |
| `8` | 3600 | `true` | `true` | `true` | `true` | `3ea8221e51dbd1ff` |
| `9` | 3600 | `true` | `true` | `true` | `true` | `c08af04508c0a0eb` |
| `10` | 3600 | `true` | `true` | `true` | `true` | `b8bae8400b867eb1` |
| `11` | 3600 | `true` | `true` | `true` | `true` | `91943034ae698ff6` |
| `12` | 3600 | `true` | `true` | `true` | `true` | `b06486d04558904e` |
