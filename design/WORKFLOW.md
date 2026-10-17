# 设计工作台工作流

> 这份文档沉淀当前工作台的层级、操作顺序和验证清单。目标不是“记住 UI”，而是每次都能从 brief 走到可评审的稿，并且知道哪一步该自动、哪一步该人来判断。

## 0. 一句话模型

```text
工作台
└─ 画布 Board
   ├─ 流程画布：筛选 A/B（手机画板，可走真实流程）
   ├─ 探索画布：登录页探索（三块静态 artboard，各有评论）
   └─ 宽幅探索画布：sheet（一个 HTML 直接铺开）
```

- **Board** 是容器，决定这是流程画布、探索画布还是宽幅 sheet。
- **Artboard** 是一块 390×844 的稿；有自己的名字、评论、选中状态。
- **HTML** 是画板的来源；一块画板只认一个 HTML（静态稿用 `?variant=` 区分方案）。
- 评论按画板保存；“本画板”是方案级，“本屏”是路由级。

## 1. 启动与检查

```bash
cd design
python3 server.py
```

打开 <http://127.0.0.1:43182/workbench.html>。

快速检查：

```bash
curl -fsS http://127.0.0.1:43182/workbench.html >/dev/null
curl -fsS http://127.0.0.1:43182/api/versions
curl -fsS 'http://127.0.0.1:43182/login-explore.html?variant=a' >/dev/null
```

浏览器如果还是旧界面，先强制刷新（`Cmd+Shift+R`）。旧 localStorage 会自动迁移，但不会把旧 sheet 画板上的评论迁到新的三块 artboard。

## 2. 两种评审方式

### 流程画布：筛选 A/B

用途：验证真实小程序流程、按钮、上传、弹窗、状态。

1. 顶部「画布」切到 `筛选 A/B`。
2. 画板标签 A/B；点标题切当前，点 `探索` 平铺，点 `手机` 单块。
3. 逐屏点，状态会真实变化；右侧切 token、设备宽度、HTML。
4. 评论模式点元素或框选，发到 `handoff.md` / Claude。

### 探索画布：登录页三块

用途：同一页面的多个方向，先看结构，不急着做真实流程。

1. 顶部「画布」切到 `登录页探索`。
2. 三块 artboard A/B/C 同时铺开；点标签或卡片切当前。
3. 每块独立评论；静态稿不接 token 面板，尺寸固定 390。
4. 点 `手机` 只看当前一块；点 `打开原型` 打开 `login-explore.html?variant=c`。
5. 直接打开 `login-explore.html`（不带 `variant`）看完整三屏展示板。

## 3. 新页面的探索流程

这是当前最重要的可复用流程。以登录页为模板：

1. **写 brief**：页面目标、用户、约束、只保留几个动作。
2. **定三个不同的重心**，不是三套皮肤：
   - A 少读：一句话 + 一个主按钮。
   - B 先看钱/先看收益：把用户最在意的数字提前。
   - C 有人带：用对话/助手降低陌生感。
3. **一个 HTML，三种单方案模式**：
   - 保留完整三屏展示板（直接打开好看）。
   - 加 `?variant=a|b|c` 单方案模式：隐藏 board header、只留 390×844 的屏幕。
   - 单方案模式必须填满 390×844，不能出现工作台/展示板的外框。
4. **在探索画布里放三块 artboard**：
   - 每块 `src` 同一个 HTML，`variant` 不同，`static: true`。
   - 名字用 `A · 一句话`、`B · 先看钱`、`C · 有人带`，不要只叫方案 1/2/3。
   - 这一层目前是代码里的 board 配置；还没有“从 UI 新建静态探索画布”的入口。新页面需要加一块 board 配置，或先用 `＋HTML` 走宽幅 sheet。
5. **评审**：
   - 先平铺看三块，判断方向，不做细节。
   - 再单块看 390 宽下的字号、按钮高度、协议行。
   - 每块 artboard 单独留评论；不要在一个评论里混 A/B/C。
6. **收敛**：
   - 选一个方向，回到真实原型（流程画布）做可交互实现。
   - 另外两个保留为参考，不删。
7. **截图与提交**：
   - 工作台 1428×983 一张；完整展示板一张；单方案 390×844 一张（需要时）。
   - 提交前删掉 `design/__*.html` 临时验证页。

## 4. 加一套 HTML

- **普通手机 HTML**：`＋HTML` → 存在 `design/` → 加到当前流程画布 → 自动平铺。
- **宽幅探索 HTML**：HTML 里加
  `<meta name="wb-artboard" content="sheet">`
  （可选 `wb-width` / `wb-height`）→ `＋HTML` 新建一块宽幅画布，整张 HTML 直接铺开。
- 上传的 HTML 最好从当前原型复制，路由/状态才对得上。
- 上传同名文件会先问覆盖；覆盖后所有引用该文件的画板会刷新。
- 探索画布的 HTML 不会出现在手机画板的 HTML 下拉里。

## 5. 评论与交接

- `C` 开关评论模式；点元素或拖框选区域。
- 评论按画板保存；“本画板”筛当前方案，“本屏”筛当前路由。
- 右侧可标记解决、重新打开、删除；底部可复制/下载交接清单。
- 静态登录稿的评论是**画板级**的；目前锚点是元素/坐标，不是源码 offset。HTML 大改后可能漂移，这是下一步要补的。

## 6. 验证清单

每次改工作台或加探索稿，至少跑：

- [ ] `workbench.html` 200，`/api/versions` 含目标 HTML。
- [ ] 探索画布显示 3 块，主画布显示 2 块，来回切不串。
- [ ] 三块静态稿内容确实不同（`?variant` 生效），不是同一屏复制三次。
- [ ] 当前 artboard 的名字、`静态稿`/`暖纸` meta、评论面板正确。
- [ ] 单块模式 390×844 没有外框、没有 board header。
- [ ] 删除/新增/上传后，其它画布不丢。
- [ ] 没有 `design/__*.html` 临时页面。
- [ ] 截图更新到 `docs/ux/`，README 链接不指向已删文件。

无头 Edge 截图可参考：

```bash
"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" \
  --headless --no-sandbox --disable-gpu --disable-dev-shm-usage \
  --hide-scrollbars --user-data-dir=/tmp/wb-shot \
  --window-size=1428,983 --virtual-time-budget=9000 \
  --screenshot=docs/ux/workbench-login-variants.png \
  http://127.0.0.1:43182/workbench.html
```

## 7. Git 与发布

- 主仓库提交按功能分：`Split login exploration into three artboards` 这种粒度。
- 截图与 README 跟功能一起提交；不要提交 `dsh-mobile-pair.*` 这类无关文件。
- 当前主仓库 `origin` 是 Cursor Origin，推送需要先 `origin auth login`；未登录时本地提交成功、push 会失败。
- `fack-claude-design/` 是独立 GitHub 仓库，但它不是当前项目工作台的镜像；不要把登录页专属配置直接同步过去。

## 8. 哪些能 skill 化

**适合自动化/技能化：**

- 启动与健康检查；
- 按固定尺寸截图；
- 检查画布/画板数量、切换、变体内容；
- 构建单文件原型、内联 CSS/JS、同步 `design/prototype.html`；
- 清理临时验证页、检查 README 图片链接；
- 收集评论并生成交接清单。

**不适合完全自动化：**

- 三个方向的重心判断；
- 文案的语气和低读写改写；
- 视觉取舍、间距/字号微调；
- 选哪一个方向继续；
- 评论该不该解决。

技能草案见 `skills/weaver-design-workbench/SKILL.md`，配套脚本在 `skills/weaver-design-workbench/scripts/`。
