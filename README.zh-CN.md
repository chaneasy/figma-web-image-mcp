# Figma Web Image MCP

[English](README.md) · **简体中文**

[快速安装](#快速安装) · [首次使用](#首次使用) · [更新与卸载](#更新与卸载) · [独立 MCP](#独立-mcp) · [工具参数速查](#工具参数速查) · [故障排查](#保存与异常处理)

用文字或 1 至 8 张参考图生成本地 PNG。这个非官方 Codex 插件也可在其他支持 stdio 的 MCP 客户端中运行。它使用 Figma 未公开的网页接口，实际生图会消耗 Figma AI 积分。结果保存在本机，不会自动插入画板或修改原设计。

## 快速安装

需要支持 `codex plugin` 的 Codex CLI、能访问 GitHub 的 Git、客户端能在 `PATH` 中找到的 Node.js 22+，以及 Chrome、Chrome Dev、Edge 或 Chromium。请查看[系统要求](#系统要求)。macOS、Windows 和 Linux 桌面使用同一个插件。

任选一种方式从 GitHub 默认分支 `main` 安装。无需构建、安装 npm 包或下载发布附件。已经用旧标签、ZIP 或独立服务安装过的用户，请先看[迁移说明](#迁移旧安装)。

**让 Codex 安装**，在本地对话粘贴以下内容。

```text
请从 GitHub 仓库 chaneasy/figma-web-image-mcp 的默认分支 main 安装 codex-figma-web-image@figma-web-image-mcp，确认插件已启用、来源未固定到标签。只检查本机环境，不登录、不上传、不生图。
```

**或在终端安装**，依次运行两条命令。

```sh
codex plugin marketplace add chaneasy/figma-web-image-mcp
codex plugin add codex-figma-web-image@figma-web-image-mcp
```

第一条添加 GitHub 插件市场，第二条安装插件、对话指引和 MCP 服务。新建对话并选择“Figma 网页生图（个人版）”。如果找不到，重启 Codex 并检查以下命令的输出，确认 `installed` 和 `enabled` 均为 `true`，且 `marketplaceSource` 指向该 GitHub 仓库。

```sh
codex plugin list --marketplace figma-web-image-mcp --json
```

## 首次使用

1. 说“检查 Figma 生图环境，不登录、不上传、不生图”。先解决自检报告中的问题。
2. 说“登录 Figma，先不要生图”。可提供一个有权使用的 Figma 设计链接。在专用浏览器中登录并打开一个设计文件，然后回到对话回复“已登录”。
3. 核对团队、项目和文件，确认默认选择或改选。登录和设置默认文件不消耗积分。
4. 准备好消耗积分时，再说“用 Figma 生成一张 1024 × 1024 的蓝色陶瓷茶壶产品照”。如果超时，先查看生成历史和积分，避免重复提交。

## 更新与卸载

更新时会拉取 `main`，其中可能包含尚未打标签的改动。更新后新建对话。

```sh
codex plugin marketplace upgrade figma-web-image-mcp
```

卸载时先移除插件，再移除市场。以下命令会保留独立数据目录中的登录、团队绑定和历史，以及已生成的图片。如需清除登录或历史，请在卸载前分别要求插件清除。

```sh
codex plugin remove codex-figma-web-image@figma-web-image-mcp
codex plugin marketplace remove figma-web-image-mcp
```

### 迁移旧安装

- 之前用 `--ref` 固定了版本时，先执行上面的两条卸载命令，再按[快速安装](#快速安装)重新添加，切换到 `main`。
- 之前从 ZIP 导入时，先在客户端中停用或移除旧插件。若在 Codex 中手动注册过同名独立 MCP，可用 `codex mcp remove figma-web-image` 移除该注册。每个客户端只启用一种方式。
- 仅当以前全局安装过旧包时，才需要用 `npm uninstall --global figma-web-image-mcp` 清理旧命令。

## 独立 MCP

其他 stdio 客户端可以直接从 GitHub 克隆并运行。已安装 Codex 插件的用户跳过本节。

```sh
git clone https://github.com/chaneasy/figma-web-image-mcp.git
cd figma-web-image-mcp
node server/index.mjs --doctor
```

在支持 `mcpServers` 的客户端中使用以下配置。将示例路径替换为本机的绝对路径，Windows 可写成 `C:/code/figma-web-image-mcp/server/index.mjs`。

```json
{
  "mcpServers": {
    "figma-web-image": {
      "command": "node",
      "args": ["/absolute/path/to/figma-web-image-mcp/server/index.mjs"]
    }
  }
}
```

在 Codex 中也可只注册独立服务。替换路径后运行以下命令。

```sh
codex mcp add figma-web-image -- node "/absolute/path/to/figma-web-image-mcp/server/index.mjs"
```

保留这个源码目录。在目录中运行 `git pull --ff-only` 并重启服务即可更新。卸载时先移除客户端中的服务配置。直接运行 `node server/index.mjs` 或附加 `--stdio` 会等待 JSON-RPC 输入，无欢迎语。用 `--help` 查看选项。

### 首次连接

先让客户端调用 `figma_check_environment`。需要登录时调用 `figma_login`，在专用浏览器登录并打开一个有权限的 Figma 设计文件，用户确认后再调用 `figma_complete_login`。不要在聊天里发送密码或 Cookie。只有用户明确提出生图或改图时才调用 `figma_generate_image`。参考图会上传到 Figma，成功生成可能消耗积分。超时后先查看 `figma_generation_history`，避免自动重发。

### 首次登录后确认一次默认文件

登录成功后，插件会展示识别到的团队、项目和文件，供你确认或改选。例如，首次登录是为了生成图片时，你会看到类似的提示。

> **Figma 登录成功**
>
> - 团队　设计部
> - 项目　品牌视觉
> - 文件　产品插图
>
> 此文件仅用于调用 Figma AI 生图。生成的图片会保存到本地，不会自动插入 Figma 画板，也不会修改原设计。
>
> 设置默认文件不扣费，实际生图会消耗 Figma AI 积分。是否将这个团队和文件设为默认生图环境？
>
> 1. 确认设为默认并继续生图
> 2. 选择其他团队或文件

仅登录时，确认只保存设置。选第二项可提供其他设计文件链接，核对新信息后再确认。未确认时不会上传参考图或提交生图，重启客户端后仍可继续设置。已有绑定的用户升级后无需重新确认。主动清除会话会删除绑定，下次登录需要重新设置。

直接接入 MCP 时，登录成功后展示 `prompt`。若返回 `setup`，等待用户明确同意，再调用 `figma_select_team`，仅传 `confirm_default` 为本次 `setup.confirmationId`。改选时传 `file_key` 重新核对文件。可用 `figma_get_current_team` 恢复待确认信息。设置成功返回 `DEFAULT_CONFIRMED`，确认操作本身不会生图。

## 系统要求

| 系统 | 需要的组件 | 登录保护 | 默认数据目录 |
| --- | --- | --- | --- |
| macOS | 系统自带的 security、osascript 和 ImageIO | 钥匙串保管密钥，AES-256-GCM 加密会话 | `~/Library/Application Support/codex-figma-web-image` |
| Windows | Windows PowerShell、系统图像解码器 | 保留原有 DPAPI CurrentUser | `%LOCALAPPDATA%\codex-figma-web-image` |
| Linux 桌面 | secret-tool、已解锁的 Secret Service、Python 3 和 Pillow 9.1+ | Secret Service 保管密钥，AES-256-GCM 加密会话 | `$XDG_DATA_HOME/codex-figma-web-image`，未指定时使用 `~/.local/share/codex-figma-web-image` |

为兼容旧版插件，系统数据目录和密钥库标识保留最初的 codex-figma-web-image 名称。独立 MCP 服务无需安装 Codex。

Linux 需要有图形桌面和可访问的密钥服务。Debian / Ubuntu 的常用软件包为 `libsecret-tools`、`gnome-keyring` 和 `python3-pil`。图片助手以 `python3 -I` 运行，Pillow 需安装在该解释器可用的系统环境或虚拟环境内。自定义浏览器目录时，沙盒打包的浏览器也必须能访问插件数据目录。WebP 解码能力取决于本机组件。

## 团队与积分

### 默认使用已绑定文件生图

文生图、改图和合成都可以直接发起，无需先列出或确认团队和项目。普通请求只需提示词。

    figma_generate_image  {"prompt":"一只展开机械键盘翅膀的翠鸟"}
    figma_generate_image  {"prompt":"雨后的城市夜景","team":"设计部"}

- 指定 team 时只使用该团队的绑定文件，不改变长期设置。未指定时使用默认团队。没有默认团队时，只有一个已绑定团队就直接使用它，未绑定的书签不计入。
- 多个团队都已绑定且没有默认时，服务返回 TEAM_REQUIRED。客户端列出已绑定团队，只问这一次使用哪个团队。想固定选择，可说“把设计部设为默认团队”。仅切换目录查询的当前团队不会改变生图默认值。
- 已选团队缺少绑定、文件归属不符或已知项目发生变化时，插件停止并提示核对文件。确认积分不足时，先询问是否改用其他团队，不会自动切换或重发。
- 只在用户要求手动选择项目或临时文件时使用 0.6.0 的选择流程。先用 figma_list_teams（for_generation=true）取得 selection_id，再用它和团队 ID 调用 figma_list_projects。确认后向生成工具传入 selection_id、team、project_id 和 project_confirmed=true，必要时附上 file_key。临时选择仅本次有效，不会覆盖绑定。

### 第一次设置

1. 在 Figma 的文件浏览器里打开团队，复制含 /files/team/ 的团队链接。告诉客户端“把这个团队加入我的团队列表，别名为设计部，暂不切换”。书签只保存名称和团队 ID。
2. 说“切换到设计部”。如果提示尚未绑定，在 Web MCP 的专用窗口登录并打开该团队的一份设计文件，再回复“已登录”。已有 Web MCP 登录时可以直接提供设计链接，要求“把这份设计文件绑定到设计部”。无需先填项目 ID。
3. 说“检查当前团队和文件归属”。核对无误后再要求生成。普通 Chrome 已登录只说明网页可以使用，模型服务需要单独完成 Web MCP 的文件验证。
4. 切换到其他团队后可重复绑定。每个团队保留一个生图文件，绑定新文件会替换该团队的旧绑定。同一账号重新登录可保留其他团队的绑定，主动退出会清除加密会话和绑定。

### 日常指令

| 对客户端说 | 实际操作 |
| --- | --- |
| 查看已知团队，标出当前和默认团队 | figma_list_teams |
| 把设计部设为默认团队 | figma_select_team，team 设为设计部，set_default 为 true |
| 切换到运营部，保留原来的默认团队 | figma_select_team，仅指定 team |
| 恢复默认团队 | figma_select_team，use_default 为 true |
| 只在这次生成中使用设计部 | 调用 figma_generate_image 时传 team 为设计部 |
| 核对当前团队和设计文件 | figma_get_current_team，verify_remote 为 true |
| 列出设计部的项目和子文件夹 | figma_list_projects，按 projectPath 逐层查看 |
| 列出这个文件夹中的文件 | figma_list_files，提供 project_id 或 project_path |
| 查看指定团队的积分，注明读取时间 | figma_get_credits，提供 team |

查询目录时若未指定团队，依次使用当前选择、默认团队和最初登录文件所属团队。切换及默认值跨进程保存。团队名称完全匹配且不区分大小写。团队重名时请使用数字 ID 或团队链接。环境变量 FIGMA_WEB_IMAGE_TEAM_ID 是归属限制，不能强制覆盖网页返回的团队。

### 目录数据从哪里来

- 团队列表包含本机书签、已绑定文件及已验证设计页明确提供的团队。Figma 的公开 REST API 没有列出当前用户全部团队 ID 的接口。缺少团队时，在文件浏览器中打开该团队并复制网址。书签只表示本机知道该团队，不保证成员资格。
- 默认从本机读取绑定信息。没有可用 Web 会话时可显示宿主同步过的网页快照。partial 为 true 的目录只列出了已知内容，空列表不代表团队没有文件。普通 Chrome 的快照不能用来授权上传或生图。
- 如需从官方 REST API 获取完整的可见文件夹目录，可在 MCP 服务环境中设置 FIGMA_WEB_IMAGE_REST_TOKEN（个人访问令牌），或设置 FIGMA_WEB_IMAGE_OAUTH_TOKEN（有相应权限的私有 OAuth 应用）。两者只配置一个。读取文件夹需要 folders:read，已有 Web 会话时还需要 current_user:read 来核对账号。公共 OAuth 应用不支持 folders:read。不要向聊天发送任何令牌。
- source 可选 auto、local、rest。auto 在有只读授权时联网，缺少授权时只返回本机数据。不会把 Web Cookie 传给 REST API，也不会从另一个账号的 REST 目录自动选文件。
- 顶层项目可以传 project_id。嵌套文件夹使用 project_path，例如 ["101","203"]。从项目列表复制完整的 projectPath。每一层都会验证父子关系。默认返回 50 条，最多 100 条，用 nextOffset 继续读取。列出文件不会自动更改团队绑定。

### 核对余额

在目标团队的设计文件中打开主菜单，悬停 AI balance。核对计划名称、剩余积分和重置日。客户端如果支持浏览器读取，可让它按这个路径检查当前可见面板，再同步到本机。宿主只能使用页面可见信息，不能导入浏览器登录凭据。

- live 为 true 时，剩余值来自已验证网页明确提供且与账号、团队、计划匹配的读数。此字段取决于网页版本，不保证可用。
- source 为 browser_snapshot 时，只是 observedAt 时刻的可见读数。满 24 小时或到达记录的重置日后，剩余值返回 null。没有可验证数据也返回 null。未知不等于零。不要把多个团队的余额直接相加。
- 企业版另可通过计划访问令牌查询用量。设置 FIGMA_WEB_IMAGE_PLAN_TOKEN（org:ai_metering_usage_read 权限）和 FIGMA_WEB_IMAGE_USAGE_EMAIL（与已登录账号对应的邮箱），再传 include_usage=true，days 为 1 到 31。usage 是该用户在整份计划中的消耗，usage.team 只统计归属当前团队的记录。用量数据可能延迟 5 至 6 小时，不能当成实时余额。教育版无需配置这些变量。

### 隐私与切换保护

本机 team-directory.json 仅保存团队 ID、名称、当前及默认选择。设计文件绑定与账号保存在加密会话中。可选的网页文件和积分快照在 team-snapshots 目录中单独加密。退出登录会删除快照，保留团队书签。不会把这些记录、令牌和网页原文写进诊断日志。切换团队不修改 Figma 文件或成员权限。识别不到归属、账号不一致、订阅计划变化、文件转移时会停止生图，不会自动改用其他团队。

### 工具调用示例

    figma_select_team  {"team":"https://www.figma.com/files/team/123456/all-folders","name":"设计部","register_only":true}
    figma_select_team  {"team":"设计部","file_key":"https://www.figma.com/design/ExampleFile123/","set_default":true}
    figma_get_current_team  {"verify_remote":true}
    figma_list_projects  {"team":"设计部"}
    figma_list_files  {"team":"设计部","project_path":["101","203"]}
    figma_get_credits  {"team":"设计部"}

当宿主已从浏览器中明确核对团队及项目归属时，可以给 figma_select_team 同时传入 register_only=true 和 browser_snapshot。必填的 project_url、project_name、file_url、file_name、observed_at 来自页面可见内容和实际读取时间。可选 remaining、monthly、reset_date 来自该文件的 AI balance。不得猜测余额、项目 ID 或文件归属。快照仅供查询，不能代替正式绑定。

目录与用量参见 Figma 官方 [Folders](https://developers.figma.com/docs/rest-api/folders-endpoints/) 和 [AI usage](https://developers.figma.com/docs/rest-api/ai-usage-endpoints/) 文档。

## 不使用积分的检查

- “检查 Figma 生图环境”调用 `figma_check_environment`，测试本机目录临时写入、进程互斥、浏览器路径、加密组件、PNG 转码和设置。不读取登录凭据，不联网，不验证模型权限或余额。系统密钥库是否已解锁需要在登录时确认。
- “只在本地检查这两张参考图，不上传”会按附图顺序试转码，返回每张图片处理后的类型和字节数，失败时指出图号。不会调用 Figma，也不会把图片写入诊断日志。
- 源码目录下运行 `node server/index.mjs --doctor` 可脱离客户端自检。退出码 0 表示通过，1 表示有项目需要处理。若 macOS 或 Linux 先启动了旧版 Node，插件会尝试使用当前用户 nvm 中的 Node 22+，优先使用明确指定的默认版本，不改系统设置。如果 PATH 中完全找不到 Node，需先修正客户端的启动环境。
- 首次安装后如果出现 `LOGIN_PENDING`，请继续原窗口的登录操作，确认进了设计文件后回复“已登录”。窗口已关闭时重新发起登录。看到 `KEYSTORE_UNAVAILABLE` 时先检查系统密钥库，插件不会改用明文存储。

## 可以直接发送的指令

| 想做什么 | 对插件说 |
| --- | --- |
| 查看上次结果 | 查看最近 5 次 Figma 生图记录，告诉我哪些已保存、哪些结果还不明确。 |
| 找回图片 | 找回上一次生成的图片，只从本机读取，不重新生图。 |
| 另存一份 | 把历史里第二张图找回，另存到当前项目的 generated/recovered-02.png。 |
| 检查接口 | 只读检查 Figma 网页兼容性，告诉我是否识别到登录身份和参考图上传信息。 |
| 查看实时阶段 | 查看当前 Figma 生图进度，不要重复提交。 |
| 设定画幅 | 把默认画幅设为 16:9，以后没有指定尺寸时使用。 |
| 设定保存位置 | 把默认保存目录设为我的“图片”目录下的 Figma 文件夹。 |
| 排序并预览 | 按原图 3、1、2 的顺序预览缩略图，只预览，不上传到 Figma。 |
| 关闭副本 | 关闭 PNG 找回副本，保留生成历史。 |
| 清理历史 | 清空全部本机生图历史和找回副本，保留我保存的原图。 |

以上操作均不提交生图请求。若要按预览顺序生成，明确说明每张图在新顺序中的用途。生成会上传指定的参考图并可能消耗积分。

## 结果找回与重复提交保护

历史区分准备中、等待响应、提交前停止、结果未确认、已保存、备用保存和保存失败。关闭对话或进程中断后，再次打开插件可以查询历史。只在有本机原图或有效副本时才能找回。找回时先验证文件类型、PNG 数据和 SHA-256。如果原图已改动，尝试副本。未指定另存位置时只返回预览及可用的原路径，另存时不覆盖已有文件。

开启历史后，插件会在发出生图请求前记录状态。5 分钟内，同一登录账号、设计文件、提示词、模型、尺寸和有序参考图内容相同的请求会被拦截，单独改变输出位置不会再次生图。确实需要新版本时请明确说“我确认再用一次积分，按相同条件另生成一张”。5 分钟后或清空历史后不再依赖这一拦截，遇到超时仍应核对积分和已有结果。

“结果未确认”表示本机无法判断服务端是否已经处理。插件不会自动重发、查询未知任务地址或承诺找回没有下载到本机的远程图片。

## 网页兼容性与进度

环境自检在本机完成。网页兼容性检查需要已保存的登录会话，会只读访问设计页，检查页面字段、登录身份和参考图上传上下文，并附最近一次本机提交的状态。每次生成前也会做一次只读检查。缺失上传上下文时阻止参考图生成，不影响通过身份检查的纯文生图。付费接口、实时积分和模型权限不能通过只读检查保证。

支持 MCP 进度通知的客户端会收到本地准备、逐张转码、网页检查、上传、等待、解码、保存和清理等阶段。等待时每 10 秒报告一次已用时间。Figma 未提供可验证的完成百分比。没有进度通知的客户端可在另一对话查询生成历史，需开启本机历史并使用相同数据目录。

## 画幅和输出位置

| 画幅 | 像素 | 画幅 | 像素 |
| --- | --- | --- | --- |
| 1:1 | 1024 × 1024 | 16:9 | 1536 × 864 |
| 9:16 | 864 × 1536 | 4:3 | 1280 × 960 |
| 3:4 | 960 × 1280 | 3:2 | 1536 × 1024 |
| 2:3 | 1024 × 1536 | 4:5 | 1024 × 1280 |
| 5:4 | 1280 × 1024 | 自定义 | 每边 256 至 2048，且为 8 的倍数 |

可在插件设置“图片生成”里调整默认画幅和保存目录。单次画幅或精确尺寸覆盖默认画幅，两者只选一种。首次默认 1:1。位置优先级从高到低为单次指定文件、默认保存目录、当前项目 generated 目录、用户文档中的 Figma-Web-Images。保存设置时会创建并检查所选目录，留空恢复默认。实际保存失败时仍会尝试插件数据目录中的 recovered 文件夹。

## 多图预览

预览返回按新顺序排列的缩略图、原图号、处理后格式、尺寸和大小。原图编号从 1 开始，每个编号须出现一次。直接调用工具时，预览和生成均传同一份原始路径数组和顺序数组，并把预览编号带入生成。插件会在上传前核对文件内容与顺序，若文件已被替换或顺序改变，会提示再次预览。预览缩略图会返回当前对话，插件不会在预览阶段将图片提交至 Figma。

## 数据保存与隐私

历史和 PNG 找回副本默认开启，与诊断日志分开。历史目录为插件数据目录下的 generation-history。记录含时间、模型、尺寸、状态、输出路径和请求摘要，不保存提示词原文、参考图、登录凭据或网页正文。历史和副本使用本机文件权限保护，PNG 副本没有额外加密，也不会进入诊断日志导出。

历史最多 100 条，查询范围为最近 30 天。副本最多 10 张、合计 128 MiB，找回期限 7 天。插件在开启历史的生图操作时清理过期文件，退出账号或关闭功能不会立即删除已有记录和副本。需要立即删除时请明确要求清空历史。关闭历史后不再新增记录或副本，也不再跨请求拦截重复提交。仅关闭副本时仍能按历史校验现有原图。

## 工具参数速查

- [默认使用已绑定文件生图](#默认使用已绑定文件生图)，仅 prompt 必填。`project_id` 指 Figma 项目，`project_dir` 仅用于本地保存。
- 预览用 figma_preview_references，生成用 figma_generate_image。reference_images 始终使用原始路径数组，reference_order 可传 [3,1,2]，发送时带上预览返回的 preview_id。只指定参考图路径时使用原始顺序。
- 生成时可传 aspect_ratio，或传 width 和 height。没有指定单次保存路径时可传 project_dir。默认值由 figma_update_settings 的 set.defaultAspectRatio 和 set.outputDirectory 控制，后者接受本地绝对路径或空字符串。
- figma_generation_history 接受 limit 或 id。figma_recover_image 可传 id 和另存路径 output_path。figma_clear_history 仅在用户明确要求时传 confirm=true。historyEnabled 和 cacheImages 控制后续的记录及副本。
- figma_check_compatibility 需要已登录。figma_check_environment 仅检查本机。MCP 请求携带 _meta.progressToken 时，服务端通过 notifications/progress 返回递增的阶段编号和说明。

## 使用

1. 在新对话中明确说：“用 Figma 生成一张……的图片”。
2. 首次使用时，插件会打开一个独立的登录窗口。手动登录 Figma，在这个窗口里打开一个有权限使用的设计文件。未指定文件时，请只打开一个设计文件。
3. 回到 MCP 客户端回复“已登录”。插件只读检查同一设计页的当前登录身份。只有确认身份后才会通过系统加密机制保存会话。验证不调用生图接口，也不保证该账户具有模型权限或剩余积分。
4. 插件会尝试关闭专用窗口并清理临时配置。若提示关闭或清理未完成，请检查窗口和返回状态。无法确认归属时，插件不会强制结束进程。
5. 首次登录时确认默认团队和文件，之后直接生成。生成成功后，服务返回预览和本地路径。保存位置遵循上面的目录优先级。

也可以单独说“检查 Figma 登录”或“清除 Figma 登录”。默认只检查本地会话文件。要求联网确认时才会重新检查页面身份。验证结果分为已确认、被拒绝和无法确认。普通错误页、限流和页面结构变化均不能作为登录成功的依据。

## 上传参考图

在支持本地附件的 MCP 客户端添加图片并说明每张图的用途。也可以提供本机文件的完整路径。

- 单张改图可以说“用 Figma 把这只杯子改成磨砂陶瓷，保留杯沿颜色和右侧把手”。
- 多图合成可以说“用 Figma 把图 2 的狐狸图案印到图 1 的杯子上，保持杯身比例”。
- 纯文生图只需描述画面。插件不会将上传失败的请求改为纯文生图。

插件按图号顺序上传 1 至 8 张静态 PNG、JPEG 或 WebP。本机限制为单张 20 MiB、合计 60 MiB、每边不超过 8192 像素、单张不超过 3600 万像素。若 WebP 无法解码，请导出静态 PNG 或 JPEG。图片会在本机重新编码，长边超过 4096 像素时缩小。若文件过大、损坏或无法读取，会在提交生图前停止。

上传内容包括去除原文件元数据的图片和缩略图，使用通用文件名。图片发送至当前设计文件关联的 Figma 服务。插件只尝试移除本次创建的临时附件关联，无法保证 Figma 端立即删除所有副本。仅上传有权使用并愿意交给 Figma 处理的图片。图生图属于生成式编辑，不保证逐像素保留原图。

## 选择模型

在插件设置的“图片生成”中更改“默认模型”，也可以说“把 Figma 生图的默认模型改成 Gemini Nano Banana 3”。首次使用及从未设置过模型的旧版升级时，默认为 **GPT Image 2.6 Sunburst**。若只想本次切换，直接说“这次用 Flare 改图”即可。单次指定优先于已保存的默认值。

| 设置显示名 | 单次调用的模型 ID |
| --- | --- |
| GPT Image 2.6 Sunburst | `gpt-image-2.6-sunburst` |
| GPT Image 2.6 Flare | `gpt-image-2.6-flare` |
| Gemini Nano Banana 3 | `gemini-nano-banana-3` |

直接调用 `figma_generate_image` 时，参考图参数为 `reference_images`，按顺序传本机绝对路径数组。省略 `model` 即使用当前设置。通过 `figma_update_settings` 修改默认值时，传入 `{"set":{"defaultModel":"GPT Image 2.6 Flare"}}`。查看选项和已保存值可调用 `figma_get_settings`。

## 导出诊断日志

在支持结构化设置的客户端，打开本插件的详情页，在“日志导出”中选择“导出诊断日志”。也可以直接说“导出 Figma 生图日志”或“导出最近 1 天的 Figma 生图异常日志”。导出无需登录和联网，不消耗积分。

| 设置 | 默认值 | 作用 |
| --- | --- | --- |
| 记录诊断日志 | 开启 | 记录登录、验证、生成和退出操作。关闭后停止新增记录。 |
| 日志保留天数 | 7 | 可选 1 至 30 天，最多保留 500 次操作。记录、保存设置和导出时清理过期数据。 |
| 导出最近几天 | 7 | 从当前时刻回溯，最长不超过保留期。 |
| 仅导出异常 | 关闭 | 开启后只导出失败、警告和未完成的操作。对比偶发错误时建议保留成功记录。 |

导出后会显示实际路径和记录数。默认数据目录下的 `diagnostics` 保存本机操作记录，`diagnostic-exports` 保存独立 JSON 文件。导出不会上传文件。注销会话不会删除日志，已导出的副本不随保留期自动删除，请自行保管。日志不记录提示词、图片、文件路径、设计文件标识、账号信息、凭据、完整请求头或响应正文。

排查时，用工具结果中的 `diagnosticId` 查找 `records` 中同一 `id` 的记录。时间为 UTC，`atMs` 是距操作开始的毫秒数。查看 `headers` 中的状态码、验证标记及建议等待时间，再检查 `response`、`decode`、`save` 和 `finish`。带参考图的操作还会记录模型来源、图片数量、序号和阶段，包括准备、初始化、传输、确认、挂载和清理。复用相同图片时可见 `reused` 标记。未完成记录可能仍在执行，也可能中途被打断，不代表服务端未受理。无法写日志时会提示 `LOG_WRITE_FAILED`，不改变原始操作的结果。

## 保存与异常处理

### 生成请求

每次调用只提交一次生图请求。收到 HTTP 200 或 202 后，插件检查服务端是否明确要求验证、报错或正在处理任务。在没有这些冲突信号时，从 `base64_image`、`image.base64` 或 `data.base64_image` 读取图片。JPEG 或 WebP 结果会转换为 PNG。只有完整通过 PNG 校验的图片才会返回预览并尝试保存。

| 状态 | 建议操作 |
| --- | --- |
| `INVALID_REFERENCE`、`REFERENCE_LIMIT`、`REFERENCE_DECODE_FAILED` | 查看第几张图出错，检查路径、大小和图片格式。 |
| `REFERENCE_UPLOAD_FAILED` | 检查日志中的上传阶段和序号。若 `generationSubmitted` 为 false，本次尚未提交生图。 |
| `REFERENCE_CLEANUP_FAILED` | 临时附件可能仍有关联，已有的生图结果可以正常使用，勿重发。 |
| `SETTINGS_UNAVAILABLE` | 无法读取生成偏好。请检查插件设置文件后再使用。 |
| `WAF_CHALLENGE` | 响应头明确要求网页验证。请在 Figma 网页查看并处理验证。单独的设计页登录检查仍可能通过。 |
| `GENERATION_PENDING` | 响应包含待处理状态或任务信息。查看原任务与积分，避免重复提交。 |
| `GENERATION_UNCONFIRMED` | 202 没有足够的结果信息。检查文件与积分，无法据此判断是否需要重新登录。 |
| `RATE_LIMITED` | 服务器返回 429。若有 `retryAfterSeconds`，可参考建议等待时间。 |
| `REAUTH_REQUIRED` | 当前请求被拒绝。检查账号与文件权限，按需重新登录。 |

错误详情只提供状态码、耗时、响应类型、是否有跳转地址等有限信息。插件不返回原始错误正文、任务地址或请求头，不自动访问响应提供的地址，也不自动重发生图。之前的版本没有记录判别 202 所需的信息，无法追溯其原因。

### 登录检查

当收到 `IDENTITY_UNCONFIRMED` 时，请查看 `probe.issue`。以下情况都不会保存新会话或提交生图请求。

| 原因 | 处理方式 |
| --- | --- |
| `BOOTSTRAP_MISSING` | 没有识别到页面初始化数据。检查是否停留在验证页，或插件是否需要更新。 |
| `SESSION_CONTEXT_MISSING` | 缺少有效会话标记或文件信息。确认设计页已加载完成。 |
| `NO_ACTIVE_USER` | 缺少有效的当前用户，或页面标记为访客、未登录或错误状态。检查登录及文件权限。 |
| `FILE_MISMATCH` | 返回的文件与目标不一致。检查专用窗口中打开的设计文件。 |
| `IDENTITY_CONFLICT` | 页面中的账号标识不一致。确认当前账号并刷新设计页。 |

- 生图前会检查本地绝对路径、目录写入权限和同名文件。请使用新的 .png 文件名。插件不会覆盖已有文件。
- 写入原位置失败时，插件会尝试存入数据目录下的 recovered 文件夹，并返回实际路径。若两个位置都写入失败，仍会返回预览，请保存该图片。退出登录不会删除已生成的图片。
- 如果发生超时、连接中断、页面验证、响应异常或图片损坏，服务端可能已经受理请求。先检查结果和积分，不要自动重发。
- 同一数据目录的多个插件进程不能同时提交生成请求。生成期间要求退出可能收到 SESSION_BUSY，须等生成结束再执行退出。退出会取消仍在等待验证的登录操作。

## 可选设置

默认不需要手动提供账户标识。插件从选定文件和已验证的登录信息中读取可用参数，缺少可选字段时不填入其他账户的值。可在启动 MCP 服务前设置环境变量。

| 变量 | 用途 |
| --- | --- |
| FIGMA_WEB_IMAGE_FILE_KEY | 指定登录时使用的 Figma 设计文件 key 或完整设计链接。未设置时在专用窗口手动打开一个文件。 |
| FIGMA_WEB_IMAGE_BROWSER | 指定本机浏览器可执行文件的绝对路径。macOS 示例为 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome。设置后无效会明确报错。 |
| FIGMA_WEB_IMAGE_DATA_DIR | 指定插件专用的数据目录。不要指向日常浏览器配置目录。 |
| FIGMA_WEB_IMAGE_USER_ID | 可选的预期用户 ID。若与当前用户不符，插件会停止操作。 |
| FIGMA_WEB_IMAGE_TEAM_ID | 可选的团队 ID。若与已确认的团队不符，插件会停止操作。 |
| FIGMA_WEB_IMAGE_CLIENT_VERSION | 可选的网页客户端版本。更新后可重新登录或调整该设置。 |

## 数据与安全

- 系统数据目录见上表。Windows 沿用 session.dpapi。macOS 和 Linux 使用 session.enc，密钥按数据目录隔离，保存在当前用户的系统密钥库。session-state.json 仅保存登录操作编号和禁用标记。迁移机器、系统账户或数据目录时请重新登录，不要复制会话文件或专用浏览器配置。
- 退出时会先禁用会话，macOS 和 Linux 同时清理对应的密钥。若密钥库暂时无法访问，请解锁后再次清除。macOS 的 operation.lock 是可复用的空文件，文件存在不代表仍在执行任务，请勿在运行时删除。
- 清除会话时先禁用旧登录，再删除加密文件。若文件被占用，工具会明确报告残留，解除占用后请再次清除。SESSION_CLEARED 表示本地会话和专用浏览器均已清理，不会注销其他浏览器。
- 插件不会读取 Codex 内置浏览器的 Cookie，也不会请求你在聊天中粘贴密码、Cookie 或令牌。
- 这个个人版依赖 Figma 未公开的网页接口，可能随 Figma 更新、WAF 策略或模型调整而失效。

## 注意

- 可用模型和权限由 Figma 账号决定。未提供在 Figma 画布内选取素材和绘制局部蒙版的工具。
- 每次成功生图都会消耗 Figma AI 积分，请只在自己明确同意时调用。
- 生图结果只保存为本地 PNG，不会自动插入 Figma 文件图层。

## 开发与发布

在仓库根目录使用 Node.js 22+ 运行自检和测试。

```sh
node server/index.mjs --doctor
node --test test/cli.test.mjs test/plugin.test.mjs test/teams.test.mjs
```

默认跳过需要真实系统密钥库的测试。设定 `TEST_SYSTEM_VAULT=1` 可运行这些测试。它们只使用随机临时目录和合成数据，并在结束后清理创建的密钥。测试不会发出真实生图请求。

插件直接从 GitHub 分发。发布新版本时同步更新 `.codex-plugin/plugin.json`、`plugin.json`、`server/config.mjs`、`package.json` 和 `package-lock.json` 的版本号，完成测试后将变更合入 `main`。可选用 Git 标签和 GitHub Release 记录版本。安装无需 ZIP 或 TGZ 附件。`package.json` 设为 `private: true`，禁止向 npm 发布。

## 版本记录

0.8.1 改为直接从 GitHub 默认分支安装和更新，停止通过 npm 分发。新增英文和简体中文双语文档，默认展示英文。

0.8.0 首次登录展示团队、项目和文件，确认一次后保存为默认选择。改选文件时重新核对。已有绑定的用户继续直接生图。

0.7.0 默认使用已绑定团队和文件直接生图，保留手动选择项目功能。只需提示词即可调用生成工具。

0.6.0 增加 GitHub 插件市场安装方式。每次生图前分两轮确认团队和项目，上传前核对文件归属。直接调用生成工具的客户端需更新必填参数。

0.5.0 增加六项团队工具，支持绑定专用文件、默认与单次切换、分层文件夹、目录及余额快照和可选的计划用量查询。

0.4.0 增加生成历史和本地找回、重复请求保护、网页兼容性检查、进度通知、九种画幅、输出目录以及多图预览排序。

0.3.0 增加跨平台会话保护、浏览器查找与清理、图片处理和进程互斥。新增离线环境及参考图预检，支持设计链接、首次登录等待状态和尺寸建议。Windows 继续使用原数据目录、加密格式和锁名称。

0.2.0 支持上传参考图和切换模型，在插件设置中增加“默认模型”。升级保留登录会话和原有日志选项，同时包含下列深浅色图标。

0.1.6 换用手绘的靛蓝山景 SVG 图标。深色主题使用浅蓝紫色外框，输入框图标单独加粗。在只支持单张输入框图标的客户端，默认配色兼顾深浅背景。

0.1.5 修复 Codex 桌面端首次连接时的协议兼容问题。日志设置继续通过标准初始化响应提供。

0.1.4 在插件详情页新增诊断日志设置和导出按钮，保留 0.1.3 的 HTTP 202 修复。升级无需重新登录，旧版未记录的请求无法补录。

0.1.3 修正了把所有 HTTP 202 都报为网页验证的问题，兼容多种图片响应结构。升级保留已保存的会话。

0.1.2 支持设计页的 `INITIAL_OPTIONS.user_data` 结构。使用此字段时，插件要求 `existing_session` 为真、文件与目标一致、用户 ID 有效，且其他可用的账号标识没有冲突。0.1.1 已打开的专用窗口可继续完成验证。

从 0.1.0 升级时请先结束旧插件的操作，关闭旧版专用登录窗口。新版在使用旧版加密会话生图前会做只读身份检查。如果旧版仍有浏览器记录且无法确认归属，请先手动关闭旧窗口，再将数据目录中的 browser-runtime.json 和 browser-profile 移到只有自己能访问的位置。旧浏览器配置可能含登录信息，不要分享或打包。
