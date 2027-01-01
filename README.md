# Wise EDA

Wise EDA 是 [DeepSeek Harness](https://github.com/deepseek-harness)（DSH）的本地插件，通过嘉立创EDA专业版客户端自带的 `lceda-pro` 本地桥接，直接操作用户正在打开、正在看着的 EDA 编辑器窗口。

它不是离线原理图/PCB 文件生成器，不读取或改写工程文件格式，不启动 headless 编辑器，也不生成文件让用户导入。读、改、检查都在真实可见的客户端会话中完成；修改后会重新读取界面状态确认。

- GitHub：<https://github.com/yaoxiangawesome/dsh-wise-eda>
- npm：<https://www.npmjs.com/package/dsh-wise-eda>
- 问题反馈：<https://github.com/yaoxiangawesome/dsh-wise-eda/issues>
- 当前版本：0.2.1（npm 包名 `dsh-wise-eda`，MIT 许可证）
- 作者公开的 PCB 实战经验：[docs/PCB_LESSONS.md](docs/PCB_LESSONS.md)

## 功能

- **连接与诊断**：检查内置桥接和可见编辑器，列出会话窗口，指定目标窗口。
- **实时读取**：读取当前原理图或 PCB 的器件、位号、型号、值、封装、坐标、引脚/焊盘、网络、导线、走线、过孔、铺铜和板框。
- **实时操作原理图**：按精确 C 编号或器件 UUID 放置；连线、网络标签、电源/地标识；移动、删除、保存；ERC、网表、BOM。
- **实时操作 PCB**：移动、画线、过孔、矩形铺铜、矩形板框；替换封装、删除、保存；DRC、Gerber、坐标、制造 BOM/网表。
- **元器件与数据手册**：查询立创商城真实参数；按 C 编号下载 PDF 数据手册到插件缓存，在 PDF 原文中搜索并返回摘录与页码；不凭记忆补全参数。
- **本机经验库**：可选保存脱敏后的排错经验，后续同类操作自动给出提示。
- **安全边界**：只暴露固定动作和参数校验；没有任意 JavaScript/Python 执行工具。写入分两步：先看变更清单，确认后才执行。

## 环境要求

| 项目 | 要求 |
| --- | --- |
| 操作系统 | Windows（面向嘉立创EDA专业版桌面客户端） |
| DSH | Desktop 0.4.x；`engines.dsh` 为 `^0.4.0-rc.2`，Node.js 22 或更新 |
| EasyEDA | 嘉立创EDA专业版桌面客户端，4.1.128 验证；已登录，工程和编辑器窗口已打开 |
| CLI | 客户端自带的 `lceda-pro`。若不在 `PATH`，把环境变量 `LCEDA_CLI_PATH` 指向其可执行文件 |
| PDF 搜索 | Python 3 + `pypdf`。优先使用 DSH 自带运行时；也可用环境变量或系统 Python |

插件本身是零运行时 npm 依赖的 ESM host 插件，不需要申请 API Key，不依赖旧的 WebSocket 扩展 `run-api-gateway`。

## 安装

### 从 npm 安装

包已发布到 npm（<https://www.npmjs.com/package/dsh-wise-eda>）。在 DSH 桌面版的插件管理中使用安装入口，填写包名：

```text
dsh-wise-eda
```

也可以让 DSH 的插件管理工具安装它（目标 `dsh-wise-eda`）。无需也不要把文件手工复制到 profile 目录；由 DSH 管理安装、启用、链接和卸载。

### 从本地源码安装

取得源码后，在 DSH 中通过插件管理安装本地目录（`plugin_manager` 的 `install_bundle`，目标为源码目录的绝对路径）。本地安装会链接源码，便于更新；不要直接改 profile。安装后在新的对话里即可看到 `easyeda_*` 工具。

### 验证

1. 打开嘉立创EDA专业版，登录并打开一个工程，让原理图或 PCB 标签页处于激活状态。
2. 在 DSH 对话里让助手调用 `easyeda_connection`（默认 `doctor`）。
3. 看到 `connected: true` 和存活的可见会话即可；再调用 `easyeda_connection` 的 `current` 确认工程和当前文档。

如果 DSH 之前已经运行，安装或更新插件后按 DSH 提示重新加载插件或重启 DSH。

## 开始使用

### 1. 选择正在看的 EDA 窗口

```text
easyeda_connection action=doctor
easyeda_connection action=sessions
easyeda_connection action=use sessionId=<目标 sessionId>
easyeda_connection action=current
```

- `doctor`：检查 `lceda-pro`、可见会话和当前选定的会话。
- `sessions`：列出所有编辑器会话；`visibleEditor: true` 表示存活、非 headless、可见。
- `use`：只接受存活且可见的会话；选定后其他工具可省略 `sessionId`。
- `current`：只读当前工程、当前文档和元素数量。
- 只有一个存活的可见会话时自动使用；多个且未指定时会停下，不会随便挑一个。

**只操作你指定的当前窗口和当前激活文档。** 要让插件操作 PCB，先在 EDA 里激活 PCB 标签页；想操作原理图就切到原理图标签页。想在同一个工程里切换文档，可以先用 `easyeda_connection current` 查看当前内容再决定。

### 2. 读取当前界面

```text
easyeda_read
easyeda_read maxItems=200
```

这是只读操作，返回工程、文档、当前画布的器件、网络、导体等。每个类别默认最多 100 条；超过时 `truncated` 会为真。读数来自正在看的编辑器，不是磁盘上的旧文件。

### 3. 找器件和查真实参数

```text
easyeda_part_search query=0603WAF1001T5E
easyeda_part_search lcscId=C25804 includeLcsc=true
easyeda_part_info lcscId=C25804
easyeda_part_info model=<完整型号>
```

- 搜索结果是候选，**候选不等于精确匹配**。放置和改封装只接受精确 `lcscId` 或 EDA 库的 `deviceUuid + libraryUuid`，不会用近似型号顶替。
- `easyeda_part_info` 带 `lcscId` 时查询立创商城公开详情 JSON；带 `model` 时先在 EDA 库中找唯一精确匹配并提取 C 编号；匹配不唯一或没有 C 编号时会停下。
- 返回内容附来源 URL；原始字段不改写。页面没有给出的参数不会被猜测补全。

### 4. PDF 数据手册

```text
easyeda_datasheet action=info lcscId=C25804
easyeda_datasheet action=fetch lcscId=C25804
easyeda_datasheet action=search lcscId=C25804 query="absolute maximum"
easyeda_datasheet action=search lcscId=C25804 query=pin maxResults=12 context=160
```

- 数据仅取自立创商城详情返回的 PDF 链接；下载到插件自己的 `cache/datasheets/`，不接到系统全局目录。
- `search` 使用 Python 的 `pypdf` 提取逐页文本后搜索，返回原文摘录和页码；没有命中返回无命中，不编造。
- 第一次下载会校验 PDF 文件签名；之后复用缓存。缓存路径以插件安装目录为基准。

### 5. 原理图编辑（两阶段）

```text
# 第一步：只预览，绝不修改
easyeda_schematic_edit action=place lcscId=C21190 x=400 y=400

# 用户看变更清单并明确确认后：完全相同的参数，只加 planToken
easyeda_schematic_edit action=place lcscId=C21190 x=400 y=400 planToken=<上一步返回的 token>
```

支持的动作：

| `action` | 必填参数 | 作用 |
| --- | --- | --- |
| `place` | `x`,`y`, 精确 `lcscId` 或 `deviceUuid`+`libraryUuid` | 放置到当前原理图；坐标单位 0.01 inch |
| `wire` | `points`（`[x1,y1,x2,y2,...]`）、`net` | 画导线，单位 0.01 inch |
| `net_label` | `net`,`x`,`y`,`rotation?` | 放网络标签 |
| `power_flag` | `net`,`identification`,`x`,`y`,`rotation?`,`mirror?` | 放电源/地；`identification` 为 `Power`、`Ground`、`AnalogGround`、`ProtectGround` |
| `move` | `targets`, `dx` 或 `dy`（或给 `x`,`y` 绝对移动） | 移动位号或 primitiveId |
| `delete` | `kind`,`ids` | 删除器件、导线、网络标签或电源标识 |
| `save` | 无 | 覆盖保存当前文档；预览会明确提示 |

- `planToken` 是单次、会话绑定的确认凭证；没有执行任何修改。
- 执行后重新读取当前界面，返回实际变化。
- 删除动作只在你确认后才执行；`save` 是覆盖保存当前文档，也会先预览提醒。
- 放置器件如果没给位号，由插件取当前空闲位号并写回。

### 6. 原理图检查和导出

```text
easyeda_schematic_verify action=drc
easyeda_schematic_verify action=drc strict=false
easyeda_schematic_verify action=netlist
easyeda_schematic_verify action=bom
```

- `drc` 是原理图 ERC。`strict` 默认 true，有 warning 也算不通过；想只看错误数可设 `strict=false`。`ui=false` 可不在界面打开面板。
- `netlist` 返回当前原理图网表文本与解析后的网络/引脚信息。
- `bom` 返回当前工程 BOM 文本。

### 7. PCB 编辑（两阶段）

与原理图一样：先不带 `planToken` 取得 `changes` 清单，确认后同参数再加 token。

| `action` | 参数 | 作用 |
| --- | --- | --- |
| `move` | `target` 或 `targets`,`dx`,`dy`（或 `x`,`y`） | 移动器件，单位 mil |
| `route` | `net`,`x1`,`y1`,`x2`,`y2`,`width?` (`layer?`) | 画一段走线；网络必须是当前 PCB 已存在的名字 |
| `via` | `net`,`x`,`y`,`holeDiameter?`,`diameter?` | 打过孔；外径必须大于孔径 |
| `pour` | `net`,`x`,`y`,`width`,`height`,`layer?` | 铺矩形铜区 |
| `board_outline` | `x`,`y`,`width`,`height`；修改多个板框用 `outlineId` | 建/改矩形板框，单位 mil |
| `replace_footprint` | `target`, 精确 `lcscId` 或 `deviceUuid`+`libraryUuid` | 高风险：新封装的焊盘网络不会自动迁移，可能断线；务必看预览 |
| `delete` | `kind`（`component`,`track`,`via`,`pour`,`outline`）,`ids` | 删除指定图元 |
| `save` | 无 | 覆盖保存当前 PCB；先预览提醒 |

`route` 是固定两点单段走线；折线可分成多段依次执行。`pour` 是矩形铺铜，不是任意多边形。板框的 `width`/`height` 是矩形尺寸，不是线宽。PCB 坐标均为 mil。

### 8. PCB 检查和生产文件

```text
easyeda_pcb_verify action=drc
easyeda_pcb_verify action=gerber name=my-board-v1
easyeda_pcb_verify action=pick_place name=my-cpl unit=mm
easyeda_pcb_verify action=bom
easyeda_pcb_verify action=netlist
```

- `drc`：运行 DRC，返回 `detailed.violations`、各分组计数和通过状态；`strict` 默认 true。`ui=true`（默认）会打开 EDA 的 DRC 面板，方便肉眼核对。
- `gerber`：从当前 PCB 导出 Gerber ZIP 到插件的 `cache/exports/`。输出文件名为 `<name>.zip`。**已有同名文件时绝不覆盖**，会明确报错，请换一个 `name`。
- `pick_place`：导出坐标文件文本，单位可选 `mm`/`inch`。
- `bom`、`netlist`：PCB 制造 BOM 与网表文本。`name` 不能带目录，插件会清理文件名。

### 9. 本机经验库（可选）

```text
easyeda_lesson_record summary="一句话规则" tool=easyeda_pcb_edit action=route errorCode=NET_NOT_FOUND details="说明"
easyeda_lesson_list
easyeda_lesson_delete id=lesson_xxxxxxxx planToken=<token>
easyeda_lesson_clear
```

存放于插件缓存 `cache/lessons.json`。只保存 summary/details/tool/action/errorCode/tags，不自动采集工程、会话或参数；自由文本里的路径和 UUID 会替换为占位符。工具失败时会自动检索相似的历史经验作为提示，历史经验可能不属于当前环境，需要核对。删除和清空同样两阶段确认，只影响本机经验库，不影响 EDA 工程。

本机经验库默认只保存在本机，不会自动上传。作者按实践整理、适合公开分享的 PCB 规则见 [docs/PCB_LESSONS.md](docs/PCB_LESSONS.md)（含器件间距、GND 铺铜与过孔、电源线宽、圆角板框、铺铜顺序等）。

## 安全与隐私

- **只看当前窗口、只改当前激活文档**；停止操作正在编辑一个重要工程前，请先在 EDA 里切换到测试工程并确认 `easyeda_connection action=current` 显示的目标正确。
- 写入、删除、覆盖保存、导出重名文件都有保护：删除/保存必须确认；导出不覆盖已有文件。
- 不安装全局软件、不发布工程、不读写工程文件、不上传工程。外部网络只用于查询公开的立创商城器件/PDF 链接及必要下载。
- 下载的 PDF、缓存、导出文件和经验库都在插件自己的 `cache/`。公开 npm 包不会包含 `cache/`、测试或本机验收结果。
- **没有任意脚本执行开关。** 这是有意的默认安全边界。
- PDF 搜索需要本机 Python + `pypdf`；插件会从运行环境中自动寻找。若你所在环境不允许执行外部 Python，`easyeda_datasheet action=search` 会明确报错，而不会改用其他来源编造内容。
- 不要为了让插件运行而把密码或 Token 写进对话、源码或工程；npm/GitHub 发布认证由用户自己的本地工具完成。

## 缓存与可配置项

插件的可覆盖路径相关环境变量：

| 环境变量 | 说明 |
| --- | --- |
| `LCEDA_CLI_PATH` | `lceda-pro` 可执行文件路径（不在 PATH 时） |
| `DSH_EASYEDA_CACHE_DIR` | 替换插件缓存根目录；默认 `<插件目录>/cache` |
| `DSH_WISE_EDA_PYTHON` | 指定用于 PDF 搜索的 Python；旧名 `DSH_EASYEDA_PYTHON` 仍兼容 |
| `DSH_HOME` / `DSH_PROFILE_DIR` | 用于发现 DSH 自带 Python；未设置时默认 `~/.dsh` |
| `DSH_EASYEDA_LESSONS_FILE` | 替换本机经验库文件路径；默认 `<缓存>/lessons.json` |

Python 探测顺序：`DSH_WISE_EDA_PYTHON` / 旧环境变量 → DSH 自带运行时 → PATH 中的 `python` → Windows 的 `py -3`。每个候选都会验证它是 Python 3 且可用 `pypdf`。

## 常见报错

| 报错/现象 | 处理 |
| --- | --- |
| `CLI_NOT_FOUND` 或 doctor 找不到 `lceda-pro` | 用客户端安装目录确认 `lceda-pro.exe` 存在；把它的绝对路径设为 `LCEDA_CLI_PATH`；重启 DSH |
| doctor 的 `connected:false` | 先启动嘉立创EDA专业版桌面客户端并登录；确认内置 CLI 没有被安全软件拦截；不需要安装或启用旧 WebSocket 扩展 |
| `NO_VISIBLE_SESSION` / 无存活会话 | 客户端还没打开工程、只有一个空闲首页，或现有会话是 headless。用 EDA 打开一个工程窗口，再 `sessions` 查看；插件不会启动 headless |
| `LISTENERS` 多个会话未指定 | 用 `easyeda_connection action=use sessionId=...` 指定目标；只保留一个可见编辑器时自动使用 |
| `DOCUMENT_NOT_ACTIVE` / 当前文档类型不符 | 在 EDA 界面切到对应标签页，或 `current` 看当前激活的文档；原理图动作不能对 PCB 执行 |
| 修改类工具返回 `preview` 和 `planToken` | 这是正常两阶段保护。把 `changes` 给用户确认，然后用完全相同的参数附加 `planToken` 再调用 |
| `PLAN_TOKEN_INVALID` / 过期 | 重新不带 token 预览；确认内容是否因其他操作变化，不要复用旧 token |
| `NET_NOT_FOUND` | 网络名必须逐字来自当前 PCB 的 `easyeda_read` 结果；不要自己拼网络名 |
| `ERC` 或 DRC 有 warning | ERC：`strict=false` 可看警告数量；DRC：读 `detailed.violations` 并修复。未连接引脚、间距等要按实际工程决定，不会自动忽略 |
| Gerber 报文件已存在 | 换一个 `name`；插件绝不覆盖旧导出版本，也不会悄悄改名 |
| `PYTHON_NOT_FOUND` | 确认 Python 3 在 PATH，或设置 `DSH_WISE_EDA_PYTHON` 指向已装好 `pypdf` 的 Python；错误信息会列出已尝试的候选与来源 |
| `PYTHON_DEPENDENCY_MISSING` | 在用于插件的 Python 中安装 `pypdf`（例如 `python -m pip install pypdf`），或把变量指向 DSH 自带运行时 Python；无需装全局 Node 依赖 |
| `PDF_NOT_FOUND` / 下载不是 PDF | 该 C 编号在商城没有可用 PDF 或被网络拦截；可先 `easyeda_datasheet action=info` 核对，绝不会用记忆代替原文 |
| `LCSC_NOT_FOUND` / 查询无结果 | C 编号或型号不匹配；先用 `easyeda_part_search` 确认精确候选，不能用近似件去放置或改封装 |
| `LCSC_HTTP_...` / 网络错误 | 商城页面接口暂时不可用、限流或网络不通；稍后重试，不把失败当空参数继续 |
| `SESSION_BUSY` 或响应超时 | EDA 正在处理重绘/弹出模态窗口或界面忙；等界面空闲、处理弹窗，再重试相同只读查询；修改动作先重新预览 |
| 工具没出现在 DSH 对话 | 确认插件已启用且版本为 0.2.1；查看 DSH 插件加载日志；通常重载插件或重启 DSH 即可。本地安装使用源码目录作为目标，不要手改 profile |
| 提示 `EASYEDA_ERROR` 且信息来自 EDA | 先按错误原文定位，再用 `easyeda_connection current` 和 `easyeda_read` 核对当前工程/文档，避免在有未保存改动的错误工程上重试 |

## 已知边界

- 本插件依赖 EasyEDA 客户端版本的内部 `lceda-pro` 接口；客户端升级若改名或改签名，需更新适配。无法确认的接口应直接报错，不会退回文件级或 headless 操作。
- 只支持在当前**激活**文档上操作，不同时编辑多个画布。要从原理图切到 PCB，先在 EDA 窗口切标签页。
- 固定动作能覆盖常用设计流程；复杂任意图形、高速布线、任意多边形铺铜或自定义脚本不是本插件的默认能力。`replace_footprint` 风险较高，焊盘网络可能丢失，属于需要人工核对的高级动作。
- PDF 搜索基于文本型 PDF；纯扫描图片 PDF 无文本时不会 OCR，也不会编造内容。
- 发布到 npm/插件市场需要维护者自己的 npm/GitHub 账号与认证；本地源码可离线安装使用。GitHub 仓库：<https://github.com/yaoxiangawesome/dsh-wise-eda>。

## 兼容性记录

- **0.2.1**：适配 DSH Desktop 0.4.x，`engines.dsh` 从 `^0.3.0-rc.5` 提升到 `^0.4.0-rc.2`，并在 0.4.0-rc.2 上重新加载验证。插件仍是零依赖 host bundle，只使用 `ctx.effect`、`ctx.tools.register` 和本地 `defineTool` 定义；0.4.0 的工具注册、工具参数 schema、输出 `render` 与 `execute` 约定兼容，无需改动任何 EasyEDA 操作或数据接口。本包不再声明兼容 DSH 0.3.x。

## 开发与测试

源码是零依赖 ESM。ESM 语法检查与离线单元测试不需要 `npm install`：

```bash
node --check index.js
node --test tests/offline.test.mjs
```

离线测试覆盖参数规范化、两阶段确认、PDF 缓存路径、经验库脱敏、Python 解释器发现顺序与失败提示、包元信息等；真实 EDA 验收不属于自动化单元测试，也不会随包发布。

## 许可证

[MIT](./LICENSE) © 2026 Wise
