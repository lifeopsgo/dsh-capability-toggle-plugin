<div align="center">

# dsh-capability-toggle-plugin

**在 DSH WebUI 中控制 agent 能力，并在运行时真正强制执行。**

[![platform](https://img.shields.io/badge/platform-DSH%20WebUI-2b7cd3?style=flat-square)](#快速开始)
![tests](https://img.shields.io/badge/tests-434%20passing-3fb950?style=flat-square)
[![release](https://img.shields.io/github/v/release/lifeopsgo/dsh-capability-toggle-plugin?style=flat-square)](https://github.com/lifeopsgo/dsh-capability-toggle-plugin/releases)
[![license](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](./LICENSE)

[![中文](https://img.shields.io/badge/README-中文-red?style=flat-square)](./README.md) [![English](https://img.shields.io/badge/README-English-blue?style=flat-square)](./README.en.md)

<img alt="技能、MCP、工具、提示词与安全能力开关" src="./docs/demo.gif" width="900">

<sub>会话 · 项目 · 全局 —— 蓝色对勾 = 开，红色叉 = 关，虚线横杠 = 未设。</sub>

</div>

## 这是什么

一个 **DeepSeek Harness（DSH）WebUI** 插件，在输入栏旁增加能力开关。它可以在会话、项目或全局层级控制**技能、MCP 服务器、工具、提示词注入、审批升权和安全守卫**。

停用不是界面上的假过滤：凡受支持的接缝，能力会在模型下一步从可见能力面中消失；无法隐藏的少数场景，也会在执行时被拦截。

## 兼容的 DSH 版本

本插件面向 **DSH 0.3 世代**，peer 声明为一条区间：

```
>=0.3.0-0 <0.4.0-0
```

含义是「0.3 的任意版本，含预发布」。npm 上的 DSH 全部版本都是 prerelease，逐条枚举 rc 的结果就是官方每发一版，插件在启动时被判定不兼容并整包跳过；本版本起按世代声明的区间覆盖整条 0.3 线。

上界刻意写成 `<0.4.0-0` 而不是 `<0.4.0`：DSH 的兼容校验按 `includePrerelease: true` 计算 semver，`0.4.0-rc.1` 排在 `0.4.0` 之下，写 `<0.4.0` 会把它放进来。0.4 世代属于破坏性变更，必须拦住。

**已验证的运行时**

| DSH 版本 | 验证方式 |
| --- | --- |
| 0.3.0-rc.3 | 类型检查、434 项测试与生产构建；另在该运行时手工通过浏览器确认面板渲染与会话级开关写入，并手工用请求确认命名路由的未认证、跨源与已认证处理 |

**区间能表达「能不能装」，表达不了「某个 API 在不在」。** 插件依赖的宿主接缝——composer 的 `data-composer-overlay` 放行口、`inputTriggers` 的 source 名单、命名路由的 `auth` 策略与 `tools.getAll`——都有测试对源码或已安装产物断言；接缝消失时相关功能退化为不生效，不会让整个插件报错。其余 0.3.x 版本没有再逐版跑过门禁，跑门禁的成本请按上表推算。

**已知限制**

- PTC 根下 `tools.getAll()` 只返回 `run_code`，公开 API 不列出程序内部的绑定工具，也不列出 MCP 组；工具页在 PTC 会话中只能看到 `run_code`，不能在该会话里切换内部工具或 MCP 组。已保存的停用状态仍会在执行前拦截调用，并隐藏对应的 `tool:<name>`、`mcp:<server>` 与 `mcp:<server>:tools` 提示词段落；`run_code` 不传给 `tools.restrict`，禁用后的调用仍由执行前检查拦截，也不能从模型 schema 中隐藏。
- MCP 按需加载（`toolLoading: 'on-demand'`）下，目录段落 `mcp:<server>:tools` 会随服务器一起隐藏；已加载到 agent 自身作用域的工具不会被隐藏，禁用后的调用仍由执行前检查拦截。
- 远程执行主机上的 agent 未接入 `workingDirectory.host`，技能发现可能只读取本地技能；该模式未验证。
- MCP 公开工具名由 `mcp__<server>__<rawName>` 拼接；当两个服务器名存在 `__` 前缀关系时（如 `github` 与 `github__list`），禁用较短名称会同时拦截较长服务器中前缀匹配的调用。公开名称本身无法判断归属，因此这里按 fail closed 处理。
- 提示词遮蔽在 reconcile 时注册。DSH 0.3 同作用域后注册的提示词段（含 MCP 说明、按需目录与工具说明）会覆盖先前的空遮蔽，直到下一次 reconcile；工具调用仍由执行前检查拒绝。

## 快速开始

需要 **Node.js ^24.22.3 或 ≥ 26.13.1**（与 DSH 0.3.x 相同）。

```bash
dsh plugin --profile web add github:lifeopsgo/dsh-capability-toggle-plugin#v3.0.0
dsh --profile web web
```

刷新页面，点击输入栏 ➕ 旁边的开关按钮打开面板。agent 运行中也能打开查看，但改动要等它空闲才能落盘。若使用其他 profile，请替换 `web`。

<details>
<summary>升级或卸载</summary>

```bash
# 升级或降级：tag 换成 releases 页面上的任意版本
dsh plugin --profile web add github:lifeopsgo/dsh-capability-toggle-plugin#v3.0.0

# 卸载
dsh plugin --profile web remove dsh-capability-toggle-plugin
```

</details>

## 功能说明

### 三级生效模型

每项能力都有三个独立层级：

```text
会话  ›  项目  ›  全局  ›  默认（启用）
```

优先顺序是**会话 › 项目 › 全局**，某层**未设**就向下一层跟随；三层都未设时保持启用。行尾徽标始终显示综合后的真实结果。

**会话级对子 agent 生效。** 本会话派生的子 agent 读取同一份会话级设置：你在会话级关掉的能力，子 agent 也用不了；你在会话级打开、而项目级本来关掉的能力，子 agent 照样可用。子 agent 会话自己写的会话级设置排在继承值之后生效，所以单独调整某个子 agent 不会反过来影响父会话。子 agent 的面板只显示它自己写的会话级设置，实际生效包含继承来的那部分，以行尾徽标为准。

继承按运行时记录的父子会话关系走；如果子会话是在父会话不在场时被单独恢复的，只有它自己头部里记的那一层父会话能被继承。

按钮只显示当前状态：点击在**开 ↔ 关**之间切换，点击右上角清除角标可回到**未设**。

### 能力分类

| Tab | 控制内容 |
| :-- | :-- |
| **技能** | 单个模型可调用技能，包含从会话工作区发现的项目级技能（`.dsh/skills`、`.agents/skills`） |
| **MCP** | MCP 服务器；展开行可查看成员工具 |
| **工具** | 单个模型可见工具及其指导段 |
| **提示词** | 经过安全筛选并探测实际存在性的提示词注入项 |
| **安全** | 审批升权和 5 个可选安全守卫 |

### 强制机制

所有机制只作用于当前 agent，不修改全局注册。

| 能力族 | 强制方式 |
| :-- | :-- |
| `tool` | 通过 `ctx.tools.restrict({ deny })` 移除；强行调用被拒绝，`tool:<name>` 指导段同时被影子化移出提示词 |
| `mcp` | 成员工具通过 `ctx.tools.restrict({ deny })` 移除；服务器的 `mcp:<server>` 指令段（即 `### MCP server: <名称>` 块，含「先调 kb.recall」这类强制指令）被影子化移出提示词；共享资源调用（`list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource`）点名已停用服务器时被拒绝 |
| `skill` | 用同名 `modelInvocable:false` 运行时技能覆盖 |
| `prompt` | 用空文本覆盖，或通过 `suppressRuntimeContext()` 抑制 |
| `approval` | scoped 审批请求直接返回 `rejected` |
| `guard` | `tools/pre-execute` 对命中调用执行拦截或确认 |

### 安全控制

关闭**审批升权**后，该 agent 的所有审批请求都会被拒绝，但不会修改系统 `/permission` 设置。

安全守卫默认关闭，按需启用：

| 守卫 | 动作 |
| :-- | :-- |
| 只读模式 | 拦截文件写入、新建和编辑 |
| 保护密钥 | 拦截常见密钥文件与凭据访问 |
| 危险 shell | 高风险 shell 命令需确认 |
| 破坏性 git | 可能丢失历史或工作区内容的 git 命令需确认 |
| 外网出站 | 网络工具与外连 shell 操作需确认 |

### 用量统计

技能、MCP 服务与工具行会显示一个小徽章，标明本会话模型调用了多少次（「调用 7 次」）。计数在面板打开时于每轮结束后刷新，只存活于单个 agent 生命周期且不持久化——与安全守卫的「命中 N 次」徽章采用同一保留策略。

统计的是**请求次数**而非成功执行次数：被守卫拦截或转确认的调用同样计入，因为「模型想要用这个能力」本身就是值得看见的信号。守卫是被调用匹配而非被调用，因此沿用自己的徽章、不显示用量；提示词与审批行同样不显示。

### 面板偏好

面板标题旁的折叠箭头展开四个设置项，存入 `localStorage`，因此刷新页面与重启浏览器后仍然保留：

| 偏好 | 作用 |
| :-- | :-- |
| **标签页显示「启用数 / 总数」** | tab 徽章由纯总数改为分数形式（`67/106`），一眼看出每族能力的启用比例；无论开关与否，悬停提示都以文字给出两个数字。 |
| **显示调用统计** | 控制上文的每行用量徽章是否显示。 |
| **显示的层级列** | 将网格收窄为仅会话级、会话级 + 项目级，或三级全显。 |
| **禁用 @ 会话引用** | 在输入框敲 `@` 时只列出文件，不再列出历史会话与子智能体会话。只影响候选菜单，已写进草稿的 `@` 引用照常解析；设置存在本机 `localStorage`，只对当前浏览器生效，宿主的会话检索请求仍会发出。 |

分数只把**已生效**的守卫计入启用数。guard 行复用同一个 `disabled` 字段表示「已激活」，与其他默认启用族的方向相反——所以审批开关打开、五个守卫都未激活时，安全 tab 显示 `1/6` 而不是 `6/6`。

收窄层级列**只影响显示**：三级优先级解析照常运行，被隐藏的项目级或全局级设定仍然生效。每行的徽章与层级开关始终反映综合解析后的状态——默认启用族显示「生效中/已停用」，守卫显示「守护中/未启用」——因此隐藏一列不会隐藏任何生效影响。名称列会吸收释放出来的宽度；布局由 CSS 变量驱动，因此与窄屏适配保持对齐。

弹层与阻断确认卡片里的文字可以用鼠标选中、按 Ctrl+C 复制；在按钮文字上拖选不会顺带触发那个按钮。

其他行为：agent 运行时，会写入设定的控件锁定——每行的层级开关、其清除徽章、以及批量菜单——但浏览保持可用，因此搜索框、层级列下拉、tab 切换、行展开照常工作；关闭弹窗或跨轮次后状态仍保留；界面语言跟随 WebUI。

## 开发

需要 Node.js ^24.22.3 或 ≥ 26.13.1（与 DSH 0.3.x 相同）。

```bash
pnpm install
pnpm typecheck && pnpm build && pnpm test   # 434 项测试
```

## 规划

以下为规划中、尚未实现：

- **跨项目同步配置** — 从其他项目复制或引用项目级配置，无需逐个项目重新配置。
- ~~**能力调用统计**~~ — 已于 v1.2.0 实现：技能、MCP 服务与工具行会以徽章显示本会话被模型调用的次数。
- ~~**分数格式的 tab 计数**~~ — 已于 v1.3.0 实现：tab 徽章改为「已启用 / 总数」，面板标题旁的折叠箭头提供三个显示偏好。安全 tab 的 guard 只有已生效才计入分子，其反转的 `disabled` 字段不会虚增启用数。
- **可自定义默认项的设置菜单** — 在设置菜单中暴露插件自身的配置项，例如新发现能力的默认状态（当前三层都未设的能力解析为启用，但可选的安全守卫默认不启用）。
- **只显示已启用 / 只显示已禁用** — 在搜索框旁增加状态过滤（搜索当前只匹配名称与描述）。安全守卫需要与分数计数同样的处理：guard 复用 `disabled` 表示「已激活」，因此「只显示已禁用」不能把实际生效中的守卫列进去。该过滤还会缩小批量操作的作用范围，因为批量作用于当前可见的所有行。
- ~~**筛选与全选**~~ — 已于 v1.1.0 实现：工具栏搜索框可筛选行，各层级的批量菜单可对当前可见的所有行执行启用/停用/清除。
- ~~**筛选全选后批量操作**~~ — 已于 v1.1.0 与筛选功能一同交付（搜索缩小范围，批量作用于当前可见行）。
- ~~**侧栏界面开关**~~ — 已由伴生插件 **dsh-ui-toggle-plugin** 交付（设置内独立的「UI 开关」分区）：隐藏侧栏品牌区、左下角仅保留设置按钮、全局面板图标横排、隐藏「新会话」与「收起侧边栏」按钮、隐藏输入框占位文案，全部即改即生效，且首次启动时自动迁移本插件已存的开关值。

---

<div align="center"><sub>MIT — 见 <a href="./LICENSE">LICENSE</a></sub></div>
