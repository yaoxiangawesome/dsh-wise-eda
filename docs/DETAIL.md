# Wise EDA 设计与实现细节

本文给维护者和需要审计行为的用户看。用户安装与逐项工具用法见 [README](../README.md)。

## 1. 目标与边界

Wise EDA 是 DSH 0.4.x 的 host 插件（本版按 DSH 0.4.0-rc.2 升级验证）。它只通过嘉立创EDA专业版客户端内置的 `lceda-pro` 本地接口调用正在运行的 EDA 编辑器，而不是调用纯 headless 程序处理工程文件，也不直接解析或写工程数据库。

核心假设：

- EDA 客户端已由用户打开、登录，并打开要操作的工程，里面有存活且非 headless 的可见编辑器 session。
- 同机 `lceda-pro` 可以访问该客户端；典型 Windows 安装中可执行文件带 `.exe` 后缀。若不在 PATH，用 `LCEDA_CLI_PATH` 指定。
- 所有编辑都不越过当前激活文档的类型（原理图或 PCB）。跨文档操作先读取当前状态，再让用户切换标签页。

这不是远程 EDA 云服务，不上传工程，不运行用户提供的任意 JavaScript/命令脚本。PDF 文本抽取是本插件自带的固定辅助脚本，只处理本地已下载的 PDF。

## 2. 模块

| 文件 | 作用 |
| --- | --- |
| `index.js` | Cordis 入口，注册 13 个固定工具、公共错误处理与经验提示 |
| `cordis.patch.yml` | DSH bundle 的补丁声明，插入 `dsh-wise-eda` 插件行 |
| `lib/define-tool.js` | 本地最小工具定义包装，校验参数与输出类型；避免依赖安装时无法解析的仅开发包 |
| `lib/cli.js` | 调用 `lceda-pro doctor/session list/invoke/activate`、管理 RPC 临时文件和插件缓存路径 |
| `lib/state.js` | 选定 session、两阶段计划 token、规范化参数摘要 |
| `lib/read.js` | 按当前激活文档类型读取原理图/PCB 的实时快照 |
| `lib/schematic.js` | 原理图固定编辑动作、预览、执行和回读；ERC/网表/BOM |
| `lib/pcb.js` | PCB 固定编辑动作、预览、执行和回读；DRC/Gerber/坐标/制造 BOM 与网表 |
| `lib/lcsc.js` | 商城 API、EDA 器件检索、PDF 缓存、Python 探测和 PDF 原文搜索 |
| `lib/lessons.js` | 脱敏的本机经验 JSON 存储与检索 |
| `scripts/pdf_search.py` | 只读 PDF 文本搜索；输出 JSON 页码/原文摘录 |
| `locale/zh.json`, `locale/en.json` | 工具说明与展示名 `Wise EDA` |

`package.json` 声明零 `dependencies`，用 Node.js 22 原生 `fetch`、`node:test` 等；`dsh` 字段指向 `./cordis.patch.yml`。安装和重载由 DSH 插件管理负责。

## 3. 生命周期与参数校验

`apply(ctx)` 在 `ctx.effect` 内注册所有工具。参数 schema 对每个动作限制类型与枚举；`define-tool.js` 在执行前检查必填字段、类型、整数/数字、枚举、数组项类型及字符串长度等，再把值传给业务函数。

工具不暴露任意代码求值接口。EDA 动作是白名单：原理图 `place/wire/net_label/power_flag/move/delete/save`，PCB `move/route/via/pour/board_outline/replace_footprint/delete/save`。未识别的 action 会直接被拒绝。

## 4. 会话选择

- `easyeda_connection doctor` 运行 `lceda-pro doctor`，列出存活可见会话并标出当前选定的 session。
- `use` 只接受 `status=alive`、`headless=false` 的会话，并把 id 保存到本插件状态文件。
- 如果调用没有 `sessionId`：优先用已选定的会话；没有选定时，仅当只有一个存活可见会话才自动使用；多个则报错让用户明确选择。不会自动挑选 headless 会话。

## 5. 两阶段变更

所有会修改 EDA 文档的动作（包括 `save`、删除及本机经验删除/清空）采用相同流程：

1. 第一次调用省略 `planToken`：只读当前状态、构造 `changes` 清单与警告，**不向 EDA 发任何写操作**；返回随机 `planToken`，有效期 30 分钟。
2. token 绑定工具名、规范化动作参数和 session；换参数、换会话、换了工具或重复使用都会失败。
3. 用户看过清单并明确确认后，用完全相同的参数加 `planToken` 调用。业务函数再次读取当前界面、核对仍然可执行，然后才调用固定编辑接口。
4. 执行后再次读取当前界面并返回实际状态/结果。失败返回明确错误码。

`planToken` 仅存在本插件的临时状态中，不写进工程；不会把预览成功描述成修改完成。

## 6. 数据来源与版本兼容

### EDA 数据

`lceda-pro invoke --session <id> --stdin` 把固定的小段调用发到该可见编辑器会话；插件不在 EDA 外部改写工程文件。EDA API 返回的对象按需裁成稳定 JSON 字段。

- 坐标单位：原理图为 0.01 inch；PCB 为 mil。
- 原理图连线 `wire` 接受扁平折线点数组；`power_flag` 的标识类型为 `Power`、`Ground`、`AnalogGround`、`ProtectGround`。
- 原理图 `net_label` 优先使用封装好的源级网络标签接口，以兼容当前客户端的属性实现；执行后回查是否只剩一个正确名称的网络标签。
- PCB `route` 是一段两点走线，要求网络名已经是当前 PCB 的既有网络。`via` 外径必须大于孔径。`pour` 和 `board_outline` 都是矩形参数。
- `replace_footprint` 明确标为高风险：新封装焊盘网络不会自动迁移，旧走线可能失去连接。预览会警告；适合先备份再使用。

原理图和 PCB 的实际返回结构随客户端版本变化。新版本上首次使用建议先做只读 `current/read` 和 DRC，确认字段符合预期再编辑。插件对无法确认的接口直接失败，不静默改用文件级实现。

### 零件与 PDF

- 商城参数：`https://wmsc.lcsc.com/ftps/wm/product/detail?productCode=C...`，以 `code=200` 的 `result` 记录为准；保留来源 URL、字段原名映射、抓取时间。
- EDA 本地器件搜索：通过 EDA `lib_Device` 接口，只做候选列表；精确 C 编号/唯一完整型号匹配才允许进入放置或查详情。不会把模糊候选自动当作替代件。
- PDF 地址只取商城详情里的 `pdfUrl`，下载前校验 HTTP 与 `%PDF` 文件签名。文件以规范化后的 C 编号为文件名保存在 `<cache>/datasheets/`；下载完整且非空才转入缓存，失败不放半截文件。
- PDF 搜索把本地 PDF 路径、关键词、上下文长度与上限交给 `scripts/pdf_search.py` 的固定参数接口；脚本用 `pypdf` 逐页读取，输出实际页码、摘录和命中计数。无命中就是无命中；图片扫描件不会 OCR，不会编造数值或引脚。

## 7. PDF 的 Python 运行时

插件不硬编码开发机的 Python 路径。`lib/lcsc.js` 的 `buildPythonCandidates` 动态生成以下候选，逐项执行迷你探针确认 Python 3 且 `importlib.util.find_spec('pypdf')`：

1. 环境变量 `DSH_WISE_EDA_PYTHON`；兼容旧名 `DSH_EASYEDA_PYTHON`、`DSH_PYTHON`。
2. DSH 自带运行时：由 `DSH_HOME` / `DSH_PROFILE_DIR` / 默认 `~/.dsh` 推 `dsh-runtimes/*/dependencies/python/python.exe`（其他平台 `bin/python3`）。
3. PATH 中的 `python`。
4. Windows 的 `py -3`。

候选路径会去引号。全部不可用时报 `PYTHON_NOT_FOUND` 并列出尝试；找到 Python 但缺 `pypdf` 时单独报依赖缺失。不会未经提示安装软件或 pip 包。测试注入假 `spawnImpl` 验证顺序与故障信息，不依赖开发机环境。

## 8. 缓存与隐私

默认缓存根目录 `<源码目录>/cache`，均可由环境变量覆盖：

- `DSH_EASYEDA_CACHE_DIR`：根目录。
- `DSH_EASYEDA_LESSONS_FILE`：经验库文件位置。
- `LCEDA_CLI_PATH`：`lceda-pro` 可执行文件。
- `DSH_WISE_EDA_PYTHON` 及兼容 Python 变量见上节。

缓存子目录含 `rpc/`（临时调用文件）、`datasheets/`、`exports/` 和 `lessons.json`。导出命名禁止路径分隔符；Gerber ZIP 等已有同名文件时绝不覆盖。工具返回的中文错误不含密钥；读取的工程信息不会自动持久化到插件以外。

经验库只保存 `summary/details/tool/action/errorCode/tags`，不采集参数、工程、会话 id 或堆栈。写入前对自由文本的 Windows/POSIX 路径、URL、UUID 做占位替换；对坏文件只报告不自动覆盖。经验检索只在当前工具错误处理或响应旁附带提示，标为历史经验，不替代实时校验。

## 9. 测试与发布

- `tests/offline.test.mjs` 使用 Node 内置测试框架，不访问 EDA、商城或外网；覆盖参数规范化、计划 token 绑定/过期、经验脱敏与去重、路径与导出扩展、PDF 结果处理、Python 探测等。测试文件不出现在 npm `files`。
- 发布前检查 `npm pack --dry-run --json`：仅含运行时所需文件与公开发元数据；不能包含 `cache/`、`tests/`、私有验收材料、本地绝对路径或个人信息。
- `package.json` 的包名、MIT 许可证、仓库与作者信息是公开发布内容。npm 发布与 GitHub 推送需要维护者自己的登录/认证，不在插件运行逻辑内，也不应让用户在对话中粘贴密钥。
- 本地安装可直接链接源码目录；升级时由 DSH 重新加载插件并重启需要刷新的会话。插件缓存和公开仓库相互独立。
