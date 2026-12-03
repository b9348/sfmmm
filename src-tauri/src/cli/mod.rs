//! sfmmm CLI：参数解析与命令分发。

pub mod args;
pub mod commands;
pub mod instructions;
pub mod output;

use clap::Parser;

use args::{AuthCommand, Command, FileCommand, ModCommand};

/// 解析参数并执行命令，返回进程退出码。
pub async fn run() -> i32 {
    // CLI 独立 UA：服务端据此只对 CLI 发布做限流，不影响 GUI 用户。
    crate::api::set_cli_mode();
    let cli = args::Cli::parse();
    let json = cli.json;
    commands::init_auth();

    match cli.command {
        Command::Auth(a) => match a.command {
            AuthCommand::Whoami => commands::auth_whoami(&a, json),
        },
        Command::Mod(m) => match m.command {
            ModCommand::Check(a) => commands::mod_check(&a, json).await,
            ModCommand::Detail(a) => commands::mod_detail(&a, json).await,
            ModCommand::List(a) => commands::mod_list(&a, json).await,
            ModCommand::Create(a) => commands::mod_create(&a, json).await,
            ModCommand::Update(a) => commands::mod_update(&a, json).await,
            ModCommand::Publish(a) => commands::mod_publish(&a, json, false).await,
            ModCommand::File(f) => match f.command {
                FileCommand::Delete(a) => commands::file_delete(&a, json).await,
            },
            ModCommand::Delete(a) => commands::mod_delete(&a, json).await,
        },
        Command::PublishShort(a) => commands::mod_publish(&a, json, true).await,
    }
}
