# 远端积压实验分支全面审计报告（2026-12）

审计基线：`origin/main` = `85793fe872c98ec9e2343cd6e0d1cf43b8fcede3`
远端非 `main` 分支总数：**73 条**（其中 `origin/b/*` 共 **30 条**，`origin/dot-b/*` 共 **23 条**，`origin/relay/*` 共 **17 条**，`origin/claude/*` 共 **2 条**，`origin/codex/*` 共 **1 条**，`origin/task/*` 共 **1 条**）。

本轮 Wave 1 逐条检查了各分支相对于 `main` 的合并祖先关系（`git merge-base`）、逐提交日志（`git log`）与三点源码差分（`git diff main...origin/<branch>`），按**零负优化、确定性模拟与只读表现解耦、不破坏静默材质/帧率/回退开关与存档兼容**红线完成成果吸收与清场定性。

---

## 一、本轮 Wave 1 已吸收合入 `main` 的高价值成果

1. **技能音效调色板按序解锁与容错回退**（源自 `origin/b/skill-audio-semantics-20261102` / `a295da7e`）：
   - 修复 `src/audio/battle.ts` 在 Node 22 / 现代微任务时序下 `Promise.all` 因可选衍生音（`skill-q.ogg`）404 提前拒绝而导致基础音效（`cast.ogg`）尚未完成解码即返回的问题；改为并发发起请求、按「基础四音色优先 → 衍生槽位音色在后」顺序等待，确保 `tests/client/audio-skill.test.ts` 与线上降级回退 100% 确定性稳定。
2. **玩家入口菜单纯净度与诊断隐藏统一**（源自 `origin/b/player-menu-clean-20261112` `1574983`）：
   - 清理 `candidate.html` 底部开发跳转导航栏（`nav[aria-label="Game versions"]`）并将 `#diagnostics` 统一设为 `hidden`，同时保留 `85793fe8` 已发布的清晰双态恢复提示文案与机器可读 `#debug-state` 探针，新增 `tests/client/player-entry-clean.test.ts`。
3. **原生交互控件按键保护与未确认瞄准生命周期闭环**（源自 `origin/dot-b/environment-material-family-20261028` `e2fdf2d` 与 `origin/dot-b/clear-stale-command-receipt-20261107` `332cbfe` / `c967c1b`）：
   - 扩展 `isInputElement` 保护原生按钮/链接/折叠菜单子节点的键盘激活；在英雄阵亡、对局终局、打开键位设置、失焦、按下 `Stop` 或触发自身瞬发技能时，自动退出未确认瞄准模式并条件撤回过期瞄准提示，且绝不误删更新的权威指令拒绝或结算播报。
4. **场景与地形纹理加载中止（AbortSignal）快速截断**（源自 `origin/dot-b/clear-stale-command-receipt-20261107` `6728df0` / `aa2acf1`）：
   - 在 `createWorld` 各串行资源节点及 `loadTerrainTexturePair` 双贴图之间检查 `signal?.aborted`，重开或页面切换时立即释放迟到纹理并停止发起后续无用请求。
5. **权威 `goldAwarded` 事件的 HUD 玩家金币回执与原创装备图标接入**（源自 `origin/relay/b-moba-gold-hud-20261106` `4d8408b` 与 `origin/relay/b-moba-equipment-icons-20261104` `ed105e5`）：
   - 新增只读 `src/ui/gold-receipt.ts` 逐逻辑步消费 `goldAwarded` 事件，按模拟时钟展示 2 秒玩家专属击杀/补刀/推塔奖励提示（后台隐藏自动冻结计时、重开归零、不参与金币总量权威计算）；
   - 吸收三件商店装备（`sunsteel_blade`、`warden_plate`、`wayfarer_boots`）原创 64×64 无字 SVG 几何源与暗/亮双主题资产（剔除原分支依赖本机全局 `@napi-rs/canvas` 的耦合脚本），接入 HUD 商店按钮并补齐 `vitest` 几何与 DOM 测试。

---

## 二、全部 30 条 `origin/b/*` 分支逐条审计结论

| 远端分支 | Tip SHA | 与 `main` 关系 | 审计处置结论 | 可否安全删除及原因 |
|---|---|---|---|---|
| `origin/b/camera-hold-follow-20261102` | `cb81877` | 核心代码已由 `d563b78` 合入 | **已吸收**（`camera-follow.ts` 与测试已在 `main`） | **可安全删除**：功能与测试已完整合入 `main` |
| `origin/b/integrated-feel-20261102` | `7a2234e` | 已由 `d563b78` 合入 + 本轮修复解锁时序 | **已吸收**（镜头临时跟随 + Q/W 音效组合已在 `main`） | **可安全删除**：合并集已被 `main` 完全覆盖 |
| `origin/b/skill-audio-semantics-20261102` | `3b8275c` | 已由 `d563b78` 合入 + Wave 1A 补齐按序解锁 | **已吸收并加固**（修复 Node 22 解锁竞态） | **可安全删除**：资产、测试与修复均在 `main` |
| `origin/b/player-menu-clean-20261112` | `1574983` | `index.html` 已在 `main`，`candidate.html` 未合 | **本轮已吸收**（保留 `85793fe` 恢复文案并补齐双入口测试） | **可安全删除**：双入口清理与测试已合入 `main` |
| `origin/b/moba-hero-selection` | `083183c` | 祖先提交已在 `main` | **已在 `main`** | **可安全删除**：`ahead=0`，完全合并 |
| `origin/b/moba-targeting-preview` | `35c82ed` | 祖先提交已在 `main` | **已在 `main`** | **可安全删除**：`ahead=0`，完全合并 |
| `origin/b/moba-skill-icons` | `f3b954c` | 祖先提交已在 `main` | **已在 `main`** | **可安全删除**：`ahead=0`，完全合并 |
| `origin/b/moba-battle-quality-candidate` | `e8c94f6` | 祖先提交已在 `main` | **已在 `main`** | **可安全删除**：`ahead=0`，完全合并 |
| `origin/b/moba-asset-viewer` | `73b3291` | 祖先提交已在 `main` | **已在 `main`** | **可安全删除**：`ahead=0`，完全合并 |
| `origin/b/moba-assets-integration` | `99f3426` | 祖先提交已在 `main` | **已在 `main`** | **可安全删除**：`ahead=0`，完全合并 |
| `origin/b/moba-event-animation` | `48faed4` | 祖先提交已在 `main` | **已在 `main`** | **可安全删除**：`ahead=0`，完全合并 |
| `origin/b/moba-hero-reactions` | `97a29a5` | 祖先提交已在 `main` | **已在 `main`** | **可安全删除**：`ahead=0`，完全合并 |
| `origin/b/moba-loader-lifecycle` | `c1de479` | 祖先提交已在 `main` | **已在 `main`** | **可安全删除**：`ahead=0`，完全合并 |
| `origin/b/moba-playable-integrated-v8` | `d32f5d9` | 祖先提交已在 `main` | **已在 `main`** | **可安全删除**：`ahead=0`，完全合并 |
| `origin/b/moba-presentation-adapter` | `c6b38d6` | 祖先提交已在 `main` | **已在 `main`** | **可安全删除**：`ahead=0`，完全合并 |
| `origin/b/moba-projectile-icon` | `641cf16` | 祖先提交已在 `main` | **已在 `main`** | **可安全删除**：`ahead=0`，完全合并 |
| `origin/b/moba-resource-sharing` | `0843444` | 祖先提交已在 `main` | **已在 `main`** | **可安全删除**：`ahead=0`，完全合并 |
| `origin/b/moba-skin-bounds` | `4822f31` | 祖先提交已在 `main` | **已在 `main`** | **可安全删除**：`ahead=0`，完全合并 |
| `origin/b/moba-unit-phase-v9` | `a244beb` | 祖先提交已在 `main` | **已在 `main`** | **可安全删除**：`ahead=0`，完全合并 |
| `origin/b/moba-basic-attack-cycle-v11` | `003884b` | 已通过 `playable-backlog` 重整合入 `main` | **已吸收**（v11 普攻周期与 Lancet 边缘已在 `main`） | **可安全删除**：历史整合前源分支 |
| `origin/b/moba-content-set-siege-20261027` | `cca9c5d` | 已通过 `playable-backlog` 重整合入 `main` | **已吸收**（攻城车独立轮轴与标准集已在 `main`） | **可安全删除**：历史整合前源分支 |
| `origin/b/moba-cloud-capture-controls-20261027` | `baecaf5` | 已通过 `playable-backlog` 重整合入 `main` | **已吸收**（确定性 capture 控制已在 `main`） | **可安全删除**：历史整合前源分支 |
| `origin/b/moba-stylized-diffuse-20261027` | `8ac7340` | 已通过 `playable-backlog` 重整合入 `main` | **已吸收并按新光照演进** | **可安全删除**：历史整合前源分支 |
| `origin/b/moba-terrain-composition` | `56f8e78` | 已通过 `playable-backlog` 重整合入 `main` | **已吸收**（`terrain-composition.ts` 已在 `main`） | **可安全删除**：历史整合前源分支 |
| `origin/b/moba-capture-mode-20261027` | `c3b6f23` | 已被 `baecaf5` / `7710c4a` 取代 | **已被后续版本取代** | **可安全删除**：早期 capture 原型 |
| `origin/b/moba-browser-smoke-candidate` | `4520ff9` | 已被现行 `tests/client/browser-smoke` 取代 | **已被后续版本取代** | **可安全删除**：早期 v8 前客户端快照 |
| `origin/b/moba-effects-consumer-candidate` | `c03bb87` | 已被 `d32f5d9`（`moba-playable-integrated-v8`）取代 | **已被后续版本取代** | **可安全删除**：效果快照消费已在 `main` |
| `origin/b/moba-live-anchor-candidate` | `9f663b1` | v7 `liveTowerAnchors` 已在 `main` | **已吸收** | **可安全删除**：`live-anchor.test.ts` 已在 `main` |
| `origin/b/moba-lighting-layer-20261027` | `38f36d1` | 同帧 GPU 盲评已明确拒绝（`Reject lighting candidate`） | **丢弃拒绝**（对比度与材质层次负优化） | **可安全删除**：已在提交记录中明确否决 |
| `origin/b/moba-recovery-candidate` | `a96956c` | 高低难度胜率跌至 74%（低于 80% 目标） | **丢弃拒绝**（破坏 AI 难度区分度） | **可安全删除**：`docs/brief.md` 已定性为未采用候选 |

---

## 三、其余 43 条远端分支（`dot-b/*`、`relay/*`、`claude/*`、`codex/*`、`task/*`）分类清场结论

### 1. 已完整合并入 `main`（`ahead=0`，共 12 条，可直接删除远端引用）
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

### 2. 核心工程成果已在本轮或前序重整吸收（共 12 条，可安全删除）
- `origin/relay/b-moba-gold-hud-20261106` (`4d8408b`)：本轮 Wave 1B 已吸收 `gold-receipt.ts` 与双测试集。
- `origin/relay/b-moba-equipment-icons-20261104` (`ed105e5`)：本轮 Wave 1B 已吸收原创三装备 SVG/PNG 资产并接入 HUD 商店（剔除本机全局 `@napi-rs/canvas` 硬编码依赖）。
- `origin/dot-b/clear-stale-command-receipt-20261107` (`01a1890`)、`origin/dot-b/death-existing-combat-trial-20261106` (`90d4fad`)、`origin/dot-b/hero-motion-review-20261111` (`486574e`)：本轮已提取其中无耦合的「阵亡/终局/失焦自动撤回瞄准与过期提示」及「世界/地形纹理加载 `AbortSignal` 快速中止」合入主线；丢弃其仅服务于历史第四试验入口 `combat-trial.ts` 的硬编码分支开关。
- `origin/relay/b-moba-hero-clip-consumer-20261106` (`43af65e`)、`origin/relay/b-moba-queued-skills-20261106` (`50fda56`)：已分别由 `6750585` 与 `fc1657a` 合入 `main`。
- `origin/codex/fixed-capture-20261103` (`1b6c6fc`)：已由 `7710c4a` 合入 `main`。
- `origin/dot-b/keybinding-source-20261027` (`01e9568`)、`origin/dot-b/keybinding-settings-20261027` (`89f0831`)、`origin/dot-b/moba-stable-asset-order-20261027` (`3f89df2`)、`origin/task/moba-local-resume-1027` (`ea7a064`)：均已通过 `playable-backlog` 合入 `main`。

### 3. 明确丢弃的负优化 / 过重试验残渣 / 离线取证归档（共 17 条，不合入 `main`，可归档删除）
- **帧率与材质安静度风险（拒绝合入）**：
  - `origin/claude/look-guide-20261114` (`78ae70f`)：包含未门控的 `volumetric-light.ts` 体积光柱与高开销后处理，已被精简无体积光污染的 `claude/look-guide-gated-20261115` (`fa3076f`) 取代。
  - `origin/dot-b/environment-material-family-20261028` (`e0d481b`)、`origin/dot-b/moba-ai-texture-pair-20261030` (`e95d9e4`)、`origin/dot-b/moba-ai-pair-game-sample-20261030` (`b5358fa`)、`origin/dot-b/moba-stonework-refinement-20261030` (`e2f92b4`)、`origin/dot-b/tower-standards-20261029` (`b768733`)：早期重体积大尺寸 PNG 原图试验，已被当前 `main` 默认采用的轻量 WebP `quiet-family-v1` 石材/泥土静默材质体系正式取代（其有价值的 `isInputElement` 键盘保护已在本轮单独提取）。
  - `origin/dot-b/forest-verge-1113` (`7f7e057`)、`origin/dot-b/forest-on-quiet-1113` (`4bc44ca`)：其健康材质回退保护已由 `4f564e3` 合入 `main`；长时合成环境风噪底床未通过真机混音听感验收，不默认混入战斗声场以免遮蔽关键技能音效。
  - `origin/dot-b/match-guide-content-20261028` (`cdbf903`)：额外常驻文字引导面板增加小屏 HUD 遮挡，核心目标提示已由精简 `battle-status` 承担。
  - `origin/relay/b-openweight-3d-001` (`21dd59e`)：含 DISO 非商用许可证依赖警告的离线 TripoSR/TripoSG 试验脚手架，严禁进入可商用/开源洁净主线。
- **纯大体积截图/日志取证归档分支（严禁合入以免膨胀仓库体积）**：
  - `origin/relay/b-moba-fixed-capture-20261105` (`774ba28`)、`origin/relay/b-moba-quiet-pair-20261112` (`b03b7c2`)、`origin/relay/b-moba-headless-gpu-001` (`3fce7a9`)、`origin/relay/b-moba-diffuse-gpu-001` (`f533d6f`)、`origin/relay/b-moba-tower-standards-smoke-20261029` (`bed1d2c`)、`origin/relay/b-moba-command-envelope-smoke-20261029` (`395687d`)、`origin/dot-b/moba-feel-frame-evidence-20261029` (`e566537`)。
