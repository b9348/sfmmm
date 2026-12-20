---
name: sfmmm-mod-publish
description: 用 sfmmm CLI 发布/管理创意工坊模组。当要发布、更新、删除模组或模组文件，或查询 mod_key 是否占用、查模组详情时使用。agent 自动发布流程必须遵守本 skill 的确认与单语言规则。
---

# sfmmm CLI 发布模组

`sfmmm` 是 SFMMM 桌面端同仓的命令行程序，供开发者与 agent 发布/管理模组。它复用桌面端的登录态与云 API，不直连数据库。

## 前置条件

- **登录态**：CLI 不提供登录命令，只读复用桌面端登录态。要么用户已在 GUI 登录（token 存在 `%APPDATA%\com.sfmmm.app\api_token`），要么设置 `SFMMM_TOKEN` 环境变量。二者都没有时任何命令都会报错。
- **PATH**：安装/更新后 `sfmmm` 才注册到用户 PATH，且只对**新开的终端**生效。老终端需重开。
- **游戏路径**：用 `--source` 现场打包时，v1/composite/v2 需要游戏目录，CLI 从 GUI 的 `config.db` 读；读不到时用 `--game-path` 显式指定。dll 按 basename 平铺，不需要游戏路径。

## 命令

```
sfmmm --json auth whoami                         # 当前登录 uid（本地解 token，不验签）
sfmmm --json mod check <modkey>                  # mod_key 是否占用
sfmmm --json mod detail <modkey> --lang zh       # 详情（含 translations/files/user_permissions）
sfmmm --json mod list --mine --lang zh           # 我的模组
sfmmm --json mod create --key <k> --lang zh --name <名称> [--desc ...] [--instructions-file <说明.md>] [--category v1] [--original] [--non-sfm-content]
sfmmm --json mod update <modkey> --lang zh [--name ...] [--version 1.2.0] [--instructions-file <说明.md>] [--category ...] [--non-sfm-content]
sfmmm --json mod publish <modkey> --lang zh --source <游戏内目录> [--name ...] [--original true|false] [--non-sfm-content] --yes
sfmmm --json mod publish <modkey> --lang zh --file <zip> --name <名称> [--original true|false] [--non-sfm-content] --yes
sfmmm --json mod publish <modkey> --lang zh --file <zip> --instructions-file <说明.md> --yes
sfmmm --json mod file delete <modkey> --lang zh --yes
sfmmm --json mod delete <modkey> --yes
sfmmm -p -m <modkey> ...                         # publish 快捷方式
```

`--json` 让 stdout 输出单行 JSON（`success`/`message`/`data` 或 `error`），agent 必须始终带上。

退出码：`0` 成功；`1` 参数/业务错误（读 stderr 或 JSON 的 `error`）；`2` 需要确认却没给 `--yes`。

## 发布流程（agent 必读）

1. **先查详情**：`mod detail <modkey> --lang <lang>`，看 `translations` 已有哪些语言、是否有现成文件、`user_permissions` 是否允许编辑。别覆盖已有语言的文本。
2. **确认 mod_key**：新建前用 `mod check <modkey>` 确认未占用。
3. **只发布一种语言**：`--lang` 指定目标语言，`publish` 只处理该语言的 `translations` 与文件，其他语言不受影响。要加第二种语言就再跑一次换 `--lang`。
4. **文件来源二选一**：
   - `--file <zip>`：已经打包好的 zip（agent 可以先用 shell 工具打包）。**包内条目路径也必须符合 category 规则**：相对安装根记录、不带 `BepInEx/plugins`/`CustomMissions` 等父级前缀（dll 按 basename 即可），否则安装时落点会错位、逐文件校验会失败。
   - `--source <dir>`（可重复）：游戏目录内的文件或目录，CLI 现场打包。**源文件必须位于游戏目录内的对应层级**：v1 在 `CustomMissions`、v2 在 `CustomMissions2/<mod_key>`、dll 在 `BepInEx/plugins`、composite（组合）在游戏根目录。发布前把构建产物放到正确位置，再调 CLI。
5. **category 必填正确**：`v1` / `v2` / `dll` / `composite`（组合）。category 错了会让安装后的逐文件校验失败。
6. **原创标记可选**：`--original true|false`。新建时不传默认为非原创；更新时**不传则保留原值**（不会误清已有的原创标记），只在明确要改时才传。
6.1 **SFM 内容标记**：默认是 SFM 内容，无需传参。非 SFM 内容加 `--non-sfm-content`（别名 `--nonSfmContent`）；更新时用 `--non-sfm-content=false` 可改回 SFM 内容，不传则保留原值。`mod detail` 返回的 `is_sfm` 字段可查看当前标记。非 SFM 内容会在列表卡片显示「非sfm」标签，并被用户的「仅sfm」筛选排除；用户端发布/编辑页对应勾选「非sfm内容」。仅当用户明确说明是非 SFM 内容时才标记为 `false`。
7. **写入必须带 `--yes`**：`publish` / `update` / `create` / `delete` 是写操作，不带 `--yes` 时只打印预览并以退出码 2 拒绝。
8. **详细说明与图片**：长说明优先用 `--instructions-file <md>`（正文里的相对图片路径按该 md 所在目录解析）；`--instructions` 直接传 Markdown 时相对图片按当前工作目录解析。指向本地图片文件的引用（`![](images/a.png)`，支持 png/jpg/jpeg/gif/webp/bmp/avif，单图 ≤20 MiB）会按 GUI 同款图种流程上传图床并替换成 CDN URL，不需要先手动上传。引用的本地图片不存在、为空或超限时会在写入前直接报错。`--desc` 是纯文本简介，不支持图片。新建带图说明时 CLI 会先创建空说明记录拿到 mod_id、上传图片后再补写说明；图片上传失败会保留已创建的记录，修正后可再用 `mod update` 重试。

## 删除红线（强制）

`mod delete` 和 `mod file delete` 是**不可逆**操作。执行前必须：

1. 先 `mod detail` 取回对象，向用户展示完整信息（mod_key、语言、文件数）。
2. 拿到用户**明确同意**后才允许加 `--yes`。
3. 禁止自行推断同意、禁止把 `--yes` 设为默认行为、禁止在用户没要求删除时调用删除命令。

skill 是行为约定而非技术强制；agent 应把它当作硬性规则遵守。

## 路径与 shell

CLI 用 Rust `PathBuf`，Windows 上 `/` 与 `\` 都可。但不同 shell 的转义不同，统一用**正斜杠**最安全：

- **Git Bash**：`\` 是转义符，`E:\a\b` 的 `\a`、`\b` 会被吃掉；用 `E:/a/b` 或 `/e/a/b`，或单引号包裹。
- **PowerShell 5.1**：路径含空格时引号容易丢，尽量用无空格路径或用 `--file "C:/path with space/x.zip"`。
- **多个文件**：用重复的 `--file a --file b`，不要用 `--file a b`。

## 失败处理

- `401` / "未登录"：提示用户先登录 GUI 或设置 `SFMMM_TOKEN`，不要自行重试。
- `403`：无权编辑该模组或语言，提示用户检查授权。
- `409`：mod_key 已存在或文件冲突，先 `detail` 再看是否该走 `update`。
- `426`：客户端版本过旧，提示用户升级桌面端。
- `file_hash 未变化` 且 `skipped: true`：内容相同，CLI 已跳过上传，属正常成功。

隐私：不要打印或提交 token、`.env`、`config.db` 的内容；不要在仓库或文档里写真实域名或密钥。
