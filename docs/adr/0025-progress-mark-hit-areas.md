# 进度条标记：可命中段起点，悬停与原生层同步

标记继续作为 B 站原生进度条的子元素（ADR-0019），几何与显隐复用原生条；但点击不再全部交给原生条：
章节刻度与广告段提供命中区（视觉不变，命中区 ±6px），点击 = 跳到该段起点，其余区域保持「点哪跳哪」。
悬停提示卡的显隐改为与原生控制层同一来源（标记可见且指针在条上才显示），不再以 250ms 轮询作为显示门；
B 站移除注入节点后由 MutationObserver 在同一微任务重注入，数据变化只做增量更新（按 key 改 left/width/class），不清空重建；
原生注入失败才回退旧浮层镜像。命中区不得吞掉原生拖拽：命中区只监听 click（命中后先 stopPropagation 再 seek），
不拦截 pointerdown/mousemove，拖拽事件照常冒泡给原生条，原生拖拽手感不变。

**Status:** accepted —— 修订 ADR-0019 的「点击、拖拽、悬停全部归原生条」；实现位于 `modules/content/native-marks.ts`。

**真机复核证据（Chrome for Testing 加载 `.output/chrome-mv3` 实测，2026-12）：**
- `.bpx-player-progress` 实测高度 4px、`overflow: visible`：±6px 命中区在视觉不变的前提下可点击，未遮挡播放器其它控件；
- 控制层隐藏态实测为 `.bpx-player-control-bottom` / `.bpx-player-control-mask` 的 `opacity: 0` 与
  `.bpx-player-control-top` 的 `visibility: hidden`（显示态 `opacity: 1`、`display: flex/block`），**不是 `display:none`**：
  悬停卡必须复用同一显隐来源，监听控制层容器的 `class/style` 变化（配合 MutationObserver 在同一微任务收起），
  指针静止时才不会继续滞留提示；
- B 站官方 `.bpx-player-progress-point-wrap` 实测存在但子节点为 0：没有可复用的官方 point 层，官方 point 注入的否决理由与 ADR-0026 一致。
- 命中区点击/拖拽的真实交互：本轮环境未配置 AI 端点，页面不产出广告/章节标记，无法在真机上点出命中区；
  交互语义由 `native-marks.test.ts` 单测锁定，配置端点后的手测项记在 `docs/manual-test.md`。

**点击冒泡处理：** 命中区 click 处理内先 `event.stopPropagation()` 再跳转，防止同一次点击继续冒泡到原生条触发
「点哪跳哪」造成二次 seek；命中区不监听 pointerdown/mousemove，拖拽仍由原生条接管。`native-marks.test.ts` 覆盖
「命中区点击只 seek 一次、不冒泡给原生条」「mousedown 在命中区、mouseup/click 在条上不触发 seek」两条回归。

**Considered options:** 整条吸附最近标记（改变原生手感，否决）；官方 point 层注入（ADR-0026 否决）；把章节刻度改回可点浮层（第二套几何与点击语义，否决）。
