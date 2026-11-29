//! sfmmm CLI 入口。与 GUI 同属一个 crate，但不调用 `app_lib::run()`（会启动窗口）。
//! 控制台子系统，stdout/stderr 可被终端与 agent 捕获。

#[tokio::main]
async fn main() {
    let code = app_lib::cli::run().await;
    if code != 0 {
        std::process::exit(code);
    }
}
