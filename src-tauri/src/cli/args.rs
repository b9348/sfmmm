//! CLI 参数定义（clap derive）。

use clap::{Parser, Subcommand};

#[derive(Debug, Parser)]
#[command(
    name = "sfmmm",
    version,
    about = "SFMMM CLI — 供开发者与 agent 自动发布/管理模组",
    long_about = None,
    subcommand_required = true,
    arg_required_else_help = true,
)]
pub struct Cli {
    /// 输出单行 JSON 到 stdout（agent 友好）
    #[arg(long, global = true)]
    pub json: bool,

    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// 账号相关（只读，复用 GUI 登录态）
    Auth(AuthArgs),
    /// 模组管理
    Mod(ModArgs),
    /// `sfmmm -p -m <modkey> ...` 快捷方式，等价于 `mod publish`
    #[command(name = "-p")]
    PublishShort(ModPublishArgs),
}

#[derive(Debug, clap::Args)]
pub struct AuthArgs {
    #[command(subcommand)]
    pub command: AuthCommand,
}

#[derive(Debug, Subcommand)]
pub enum AuthCommand {
    /// 显示当前登录用户 id（从令牌本地解出，不验签）
    Whoami,
}

#[derive(Debug, clap::Args)]
pub struct ModArgs {
    #[command(subcommand)]
    pub command: ModCommand,
}

#[derive(Debug, Subcommand)]
pub enum ModCommand {
    /// 检查 mod_key 是否已被占用
    Check(CheckArgs),
    /// 查看模组详情
    Detail(DetailArgs),
    /// 列出我的模组
    List(ListArgs),
    /// 新建模组
    Create(ModCreateArgs),
    /// 更新模组信息（只覆盖传入语言）
    Update(ModUpdateArgs),
    /// 新建或更新模组并发布文件
    Publish(ModPublishArgs),
    /// 文件记录管理
    File(FileArgs),
    /// 删除模组（需 --yes）
    Delete(DeleteArgs),
}

#[derive(Debug, clap::Args)]
pub struct CheckArgs {
    /// 模组标识
    pub modkey: String,
}

#[derive(Debug, clap::Args)]
pub struct DetailArgs {
    /// 模组标识
    pub modkey: String,
    /// 展示语言（详情正文按该语言拍平）
    #[arg(long, default_value = "zh")]
    pub lang: String,
}

#[derive(Debug, clap::Args)]
pub struct ListArgs {
    /// 只列当前登录用户的模组
    #[arg(long)]
    pub mine: bool,
    #[arg(long, default_value = "zh")]
    pub lang: String,
}

#[derive(Debug, clap::Args)]
pub struct ModCreateArgs {
    /// 模组标识（唯一）
    #[arg(long)]
    pub key: String,
    /// 语言代码，如 zh / en / ja
    #[arg(long, default_value = "zh")]
    pub lang: String,
    /// 模组名称
    #[arg(long)]
    pub name: String,
    #[arg(long)]
    pub desc: Option<String>,
    /// 详细说明（Markdown）。指向本地图片文件的引用会先上传图床再替换为 URL
    #[arg(long)]
    pub instructions: Option<String>,
    /// 从文件读取详细说明（Markdown）；相对图片路径按文件所在目录解析
    #[arg(
        long = "instructions-file",
        value_name = "PATH",
        conflicts_with = "instructions"
    )]
    pub instructions_file: Option<String>,
    /// 分类：v1 / v2 / dll / composite（组合）
    #[arg(long, default_value = "v1")]
    pub category: String,
    #[arg(long)]
    pub original: bool,
    /// 标记为非 SFM 内容（默认是 SFM 内容，无需传参）。
    /// 加 `--non-sfm-content` 标记为非 SFM；更新时用 `--non-sfm-content=false` 改回 SFM，不传则保留原值
    #[arg(
        long = "non-sfm-content",
        visible_alias = "nonSfmContent",
        value_name = "TRUE|FALSE",
        num_args = 0..=1,
        default_missing_value = "true",
        require_equals = true
    )]
    pub non_sfm_content: Option<bool>,
    /// 确认写入（创建模组）
    #[arg(long)]
    pub yes: bool,
}

#[derive(Debug, clap::Args)]
pub struct ModUpdateArgs {
    /// 模组标识
    pub modkey: String,
    #[arg(long, default_value = "zh")]
    pub lang: String,
    #[arg(long)]
    pub name: Option<String>,
    #[arg(long)]
    pub desc: Option<String>,
    /// 详细说明（Markdown）。指向本地图片文件的引用会先上传图床再替换为 URL
    #[arg(long)]
    pub instructions: Option<String>,
    /// 从文件读取详细说明（Markdown）；相对图片路径按文件所在目录解析
    #[arg(
        long = "instructions-file",
        value_name = "PATH",
        conflicts_with = "instructions"
    )]
    pub instructions_file: Option<String>,
    #[arg(long)]
    pub version: Option<String>,
    #[arg(long)]
    pub category: Option<String>,
    #[arg(long)]
    pub original: Option<bool>,
    /// 标记为非 SFM 内容（默认是 SFM 内容，无需传参）。
    /// 加 `--non-sfm-content` 标记为非 SFM；更新时用 `--non-sfm-content=false` 改回 SFM，不传则保留原值
    #[arg(
        long = "non-sfm-content",
        visible_alias = "nonSfmContent",
        value_name = "TRUE|FALSE",
        num_args = 0..=1,
        default_missing_value = "true",
        require_equals = true
    )]
    pub non_sfm_content: Option<bool>,
    /// 确认写入（更新模组）
    #[arg(long)]
    pub yes: bool,
}

#[derive(Debug, clap::Args)]
pub struct ModPublishArgs {
    /// 模组标识（位置参数；`sfmmm -p -m <modkey>` 时由 -m 提供）
    #[arg(required = false)]
    pub modkey: Option<String>,
    /// 模组标识（短标志形式，供 `-p -m <modkey>` 使用）
    #[arg(short = 'm', long = "mod", conflicts_with = "modkey")]
    pub mod_flag: Option<String>,
    /// 语言代码
    #[arg(long, default_value = "zh")]
    pub lang: String,
    /// 已打包好的 zip（可重复传多个）
    #[arg(long = "file", value_name = "PATH")]
    pub files: Vec<String>,
    /// 游戏目录内的来源文件或目录（可重复传），CLI 现场打包
    #[arg(long = "source", value_name = "PATH", conflicts_with = "files")]
    pub sources: Vec<String>,
    /// 分类：v1 / v2 / dll / composite
    #[arg(long, default_value = "v1")]
    pub category: String,
    /// 标记原创（true/false）；更新时不传则保留原值
    #[arg(long, value_name = "TRUE|FALSE")]
    pub original: Option<bool>,
    /// 标记为非 SFM 内容（默认是 SFM 内容，无需传参）。
    /// 加 `--non-sfm-content` 标记为非 SFM；更新时用 `--non-sfm-content=false` 改回 SFM，不传则保留原值
    #[arg(
        long = "non-sfm-content",
        visible_alias = "nonSfmContent",
        value_name = "TRUE|FALSE",
        num_args = 0..=1,
        default_missing_value = "true",
        require_equals = true
    )]
    pub non_sfm_content: Option<bool>,
    /// 游戏目录（未指定时从 GUI config.db 读取）
    #[arg(long)]
    pub game_path: Option<String>,
    #[arg(long)]
    pub name: Option<String>,
    #[arg(long)]
    pub desc: Option<String>,
    /// 详细说明（Markdown）。指向本地图片文件的引用会先上传图床再替换为 URL
    #[arg(long)]
    pub instructions: Option<String>,
    /// 从文件读取详细说明（Markdown）；相对图片路径按文件所在目录解析
    #[arg(
        long = "instructions-file",
        value_name = "PATH",
        conflicts_with = "instructions"
    )]
    pub instructions_file: Option<String>,
    #[arg(long, default_value = "1.0.0")]
    pub version: String,
    /// 确认发布（写操作）
    #[arg(long)]
    pub yes: bool,
}

impl ModPublishArgs {
    /// 取模组标识：位置参数或 -m 短标志，二者必须且只能有一个。
    pub fn resolved_modkey(&self) -> Result<&str, String> {
        match (&self.modkey, &self.mod_flag) {
            (Some(k), None) => Ok(k.as_str()),
            (None, Some(k)) => Ok(k.as_str()),
            (Some(_), Some(_)) => Err("模组标识只能指定一次（位置参数或 -m）".into()),
            (None, None) => Err("缺少模组标识：用位置参数或 -m <modkey> 指定".into()),
        }
    }

    pub fn resolved_sfm_content(&self) -> Option<bool> {
        resolve_sfm_content(self.non_sfm_content)
    }
}

/// 把「非 SFM 内容」标记换算成库里的 `is_sfm`：`true`（非 SFM）→ `false`，`false`（SFM）→ `true`。
/// 未传返回 None：新建时调用方按默认 `true`（SFM 内容）处理，更新时保留原值。
fn resolve_sfm_content(non_sfm_content: Option<bool>) -> Option<bool> {
    non_sfm_content.map(|non_sfm| !non_sfm)
}

impl ModCreateArgs {
    pub fn resolved_sfm_content(&self) -> Option<bool> {
        resolve_sfm_content(self.non_sfm_content)
    }
}

impl ModUpdateArgs {
    pub fn resolved_sfm_content(&self) -> Option<bool> {
        resolve_sfm_content(self.non_sfm_content)
    }
}

#[derive(Debug, clap::Args)]
pub struct FileArgs {
    #[command(subcommand)]
    pub command: FileCommand,
}

#[derive(Debug, Subcommand)]
pub enum FileCommand {
    /// 删除某语言的模组文件（需 --yes）
    Delete(FileDeleteArgs),
}

#[derive(Debug, clap::Args)]
pub struct FileDeleteArgs {
    /// 模组标识
    pub modkey: String,
    #[arg(long, default_value = "zh")]
    pub lang: String,
    #[arg(long)]
    pub yes: bool,
}

#[derive(Debug, clap::Args)]
pub struct DeleteArgs {
    /// 模组标识
    pub modkey: String,
    #[arg(long)]
    pub yes: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[test]
    fn sfm_content_flag_forms() {
        let parse = |args: &[&str]| Cli::try_parse_from(args).expect("参数应可解析");

        // 不传：新建默认 SFM（None 由调用方按 true 处理），更新保留原值
        let cli = parse(&["sfmmm", "mod", "publish", "demo", "--file", "a.zip", "--yes"]);
        let Command::Mod(m) = cli.command else { unreachable!() };
        let ModCommand::Publish(a) = m.command else { unreachable!() };
        assert_eq!(a.resolved_sfm_content(), None);

        // 裸开关：标记为非 SFM（is_sfm=false）
        let cli = parse(&["sfmmm", "mod", "publish", "demo", "--non-sfm-content", "--yes"]);
        let Command::Mod(m) = cli.command else { unreachable!() };
        let ModCommand::Publish(a) = m.command else { unreachable!() };
        assert_eq!(a.resolved_sfm_content(), Some(false));

        // 别名 --nonSfmContent
        let cli = parse(&["sfmmm", "mod", "update", "demo", "--nonSfmContent", "--yes"]);
        let Command::Mod(m) = cli.command else { unreachable!() };
        let ModCommand::Update(a) = m.command else { unreachable!() };
        assert_eq!(a.resolved_sfm_content(), Some(false));

        // 裸开关放在位置参数之前不吞掉后续参数
        let cli = parse(&["sfmmm", "mod", "update", "--non-sfm-content", "demo", "--yes"]);
        let Command::Mod(m) = cli.command else { unreachable!() };
        let ModCommand::Update(a) = m.command else { unreachable!() };
        assert_eq!(a.modkey, "demo");
        assert_eq!(a.resolved_sfm_content(), Some(false));

        // 显式改回 SFM（is_sfm=true）
        let cli = parse(&["sfmmm", "mod", "update", "demo", "--non-sfm-content=false", "--yes"]);
        let Command::Mod(m) = cli.command else { unreachable!() };
        let ModCommand::Update(a) = m.command else { unreachable!() };
        assert_eq!(a.resolved_sfm_content(), Some(true));

        let cli = parse(&["sfmmm", "mod", "create", "--key", "k", "--name", "n", "--nonSfmContent=false", "--yes"]);
        let Command::Mod(m) = cli.command else { unreachable!() };
        let ModCommand::Create(a) = m.command else { unreachable!() };
        assert_eq!(a.resolved_sfm_content(), Some(true));

        // 旧的 --sfm-content 写法已移除
        assert!(Cli::try_parse_from([
            "sfmmm", "mod", "update", "demo", "--sfm-content", "false", "--yes"
        ])
        .is_err());
    }
}
