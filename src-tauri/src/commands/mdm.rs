//! MDM（Mister Download Manager）集成：把下载任务交给正在运行的 MDM。
//!
//! 通道用 MDM 自己的自动化 API——和浏览器扩展、CLI、MCP 助手走同一条：
//! MDM 运行时在 127.0.0.1 的随机端口监听，并把端口和 token 写进数据目录的
//! `ipc.json`（Windows `%APPDATA%\misterdownloadmanager\ipc.json`，
//! macOS `~/Library/Application Support/misterdownloadmanager/ipc.json`，
//! Linux `~/.local/share/misterdownloadmanager/ipc.json`）。连上后发一行 JSON：
//! `{"token":"…","url":"…","silent":true}`，MDM 答 `ok` 即建好任务。
//!
//! 加下载这条命令在 API 关闭时同样有效（等同命令行 `/d /n`），无需让用户先
//! 执行 `misterdownloadmanager-cli api on`；只有查询列表/动作才需要开 API。
//!
//! 不查找安装路径、不代为启动：MDM 的浏览器扩展也只是往"已经开着的 MDM"
//! 推送。便携版的 `ipc.json` 在它自己的 `data` 目录，位置无从得知，刻意不猜。
//! 读不到 ipc.json 或连不上端口时由前端提示「请先打开 MDM」并复制地址。
//!
//! 域名改写交给 `db::cdn::rewrite_url`：用户在设置里选的线路（含自动测速结论）
//! 对内置下载和 MDM 必须一致，否则同一次下载两种速度。

use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;

use serde::Deserialize;
use serde::Serialize;
use serde_json::json;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

/// 回环连接的读写超时：本机通信慢成这样就是没起来，不必久等。
const IO_TIMEOUT: Duration = Duration::from_secs(5);
/// 端口探测超时：回环 connect 正常是亚毫秒级，等这么久还没结果就是没监听。
const PROBE_TIMEOUT: Duration = Duration::from_millis(600);

/// MDM 写在数据目录里的连接信息。token 每次启动都会变，旧文件会连不上。
#[derive(Deserialize)]
struct IpcEndpoint {
    port: u16,
    token: String,
}

/// 找到 `ipc.json`。优先用 Windows 的 APPDATA，其次 HOME 下 macOS/Linux 两处。
/// 便携版放在 MDM 自己的程序目录，与本程序无关，不做路径猜测。
fn ipc_path() -> Option<PathBuf> {
    if let Some(appdata) = std::env::var_os("APPDATA") {
        let path = PathBuf::from(appdata)
            .join("misterdownloadmanager")
            .join("ipc.json");
        if path.is_file() {
            return Some(path);
        }
    }
    let home = PathBuf::from(std::env::var_os("HOME")?);
    [
        home.join("Library/Application Support/misterdownloadmanager/ipc.json"),
        home.join(".local/share/misterdownloadmanager/ipc.json"),
    ]
    .into_iter()
    .find(|p| p.is_file())
}

fn read_endpoint() -> Option<IpcEndpoint> {
    serde_json::from_str(&std::fs::read_to_string(ipc_path()?).ok()?).ok()
}

/// 探测端口：能连上就说明 MDM 正开着。
async fn connect(port: u16) -> Option<TcpStream> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    match tokio::time::timeout(PROBE_TIMEOUT, TcpStream::connect(addr)).await {
        Ok(Ok(stream)) => Some(stream),
        _ => None,
    }
}

/// 发一行 JSON 并读回一行应答。MDM 的协议就是"一行请求、一行应答"。
async fn exchange(stream: TcpStream, line: &str) -> Result<String, String> {
    let (reader, mut writer) = stream.into_split();
    let payload = format!("{line}\n");
    tokio::time::timeout(IO_TIMEOUT, writer.write_all(payload.as_bytes()))
        .await
        .map_err(|_| "向 MDM 发送指令超时".to_string())?
        .map_err(|e| format!("向 MDM 发送指令失败: {e}"))?;
    tokio::time::timeout(IO_TIMEOUT, writer.flush())
        .await
        .map_err(|_| "刷新 MDM 连接超时".to_string())?
        .map_err(|e| format!("刷新 MDM 连接失败: {e}"))?;

    let mut reader = BufReader::new(reader);
    let mut answer = String::new();
    tokio::time::timeout(IO_TIMEOUT, reader.read_line(&mut answer))
        .await
        .map_err(|_| "读取 MDM 应答超时".to_string())?
        .map_err(|e| format!("读取 MDM 应答失败: {e}"))?;
    Ok(answer.trim().to_string())
}

/// 组一行任务载荷。必须是一行：MDM 按行读，中间换行会截成两条指令。
/// `silent:true` 对应命令行 `/n`：不弹 Download File Info，直接开始下载。
fn build_payload(token: &str, url: &str) -> String {
    // 刻意不带 user_agent：MDM 不传时会先用默认浏览器 UA、被站点拒绝后再回退到
    // 自身 UA；固定传 sfmmm/<版本> 会跳过这套策略，对第三方源反而不利。
    json!({
        "token": token,
        "url": url,
        "silent": true,
    })
    .to_string()
}

/// 加下载的应答只会是 `ok` 或 `{"id":…}` / `{"pending":…}`，其余都算失败。
/// 不能放宽成"任意不含 error 的对象"：`busy` / `denied` / `{"error":…}` 必须暴露。
fn is_success(answer: &str) -> bool {
    let answer = answer.trim();
    if answer.eq_ignore_ascii_case("ok") {
        return true;
    }
    matches!(
        serde_json::from_str::<serde_json::Value>(answer),
        Ok(v) if v.is_object()
            && v.get("error").is_none()
            && (v.get("id").is_some() || v.get("pending").is_some())
    )
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MdmStatus {
    /// MDM 是否正在运行（= ipc.json 有效且本地端口在监听）
    pub running: bool,
}

/// 探测 MDM 是否在运行。前端据此决定是否给出「请先打开 MDM」提示。
/// 只验 ipc.json 可解析且端口在监听：判活不需要 `query:list` 把整个下载列表拉回来，
/// 也不需要关心自动化 API 的开/关状态（加下载在 API 关闭时同样有效）。
#[tauri::command(rename_all = "snake_case")]
pub async fn mdm_status() -> MdmStatus {
    let running = match read_endpoint() {
        Some(ep) => connect(ep.port).await.is_some(),
        None => false,
    };
    MdmStatus { running }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MdmSendResult {
    /// MDM 是否正在运行（false 时前端提示用户先打开它）
    pub running: bool,
    /// 是否真的把任务交出去了
    pub sent: bool,
    /// 实际交给 MDM 的地址（已按当前线路改写），未运行时前端用它复制到剪贴板
    pub url: String,
    /// 失败原因（未运行时为 None，由前端按 `running` 分支给文案）
    pub error: Option<String>,
}

fn send_result(running: bool, sent: bool, url: String, error: Option<String>) -> MdmSendResult {
    MdmSendResult {
        running,
        sent,
        url,
        error,
    }
}

/// 把下载任务交给 MDM。
///
/// 地址先经 `cdn::rewrite_url` 改写，保证 MDM 拿到的域名与软件内选定的线路一致
/// （用户关掉优选域名时，MDM 也必须走原始域名）。
#[tauri::command(rename_all = "snake_case")]
pub async fn mdm_send_download(url: String) -> Result<MdmSendResult, String> {
    if url.trim().is_empty() {
        return Err("缺少下载地址".into());
    }
    let rewritten = crate::db::cdn::rewrite_url(&url);

    // ipc.json 不存在 = MDM 没开过（或用的是我们不认识的便携版位置）
    let endpoint = match read_endpoint() {
        Some(ep) => ep,
        None => return Ok(send_result(false, false, rewritten, None)),
    };
    // 端口没监听 = MDM 已退出，ipc.json 只是残留
    let stream = match connect(endpoint.port).await {
        Some(stream) => stream,
        None => return Ok(send_result(false, false, rewritten, None)),
    };

    let line = build_payload(&endpoint.token, &rewritten);
    match exchange(stream, &line).await {
        Ok(answer) if is_success(&answer) => Ok(send_result(true, true, rewritten, None)),
        Ok(answer) => Ok(send_result(
            true,
            false,
            rewritten,
            Some(format!("MDM 拒绝任务: {answer}")),
        )),
        Err(e) => Ok(send_result(true, false, rewritten, Some(e))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 载荷必须是一行 JSON，且带齐 token/url/silent：
    /// MDM 按行读，token 错了直接 denied，缺 silent 会弹它的下载信息窗。
    #[test]
    fn payload_is_one_json_line_with_required_fields() {
        let payload = build_payload("secret-token", "https://img.example.com/file/sfm/1.zip");
        assert!(!payload.contains('\n'), "MDM 一次只读一行");
        let value: serde_json::Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(value["token"], "secret-token");
        assert_eq!(value["url"], "https://img.example.com/file/sfm/1.zip");
        assert_eq!(value["silent"], true);
        assert!(value.get("user_agent").is_none(), "不该覆盖 MDM 的 UA 策略");
    }

    /// 中文文件名常见，JSON 转义后仍应还原成原地址。
    #[test]
    fn payload_tolerates_non_ascii_url() {
        let url = "https://img.example.com/file/sfm/1794282813707_塞雷卡_en.zip";
        let value: serde_json::Value = serde_json::from_str(&build_payload("t", url)).unwrap();
        assert_eq!(value["url"], url);
    }

    #[test]
    fn ipc_endpoint_parses() {
        let ep: IpcEndpoint = serde_json::from_str(r#"{"port":12345,"token":"abc"}"#).unwrap();
        assert_eq!(ep.port, 12345);
        assert_eq!(ep.token, "abc");
        assert!(serde_json::from_str::<IpcEndpoint>(r#"{"port":12345}"#).is_err());
    }

    #[test]
    fn only_ok_or_add_answer_counts_as_success() {
        assert!(is_success("ok"));
        assert!(is_success(" ok \n"));
        assert!(is_success(r#"{"id":7}"#));
        assert!(is_success(r#"{"id":null,"pending":true}"#));
        assert!(!is_success("denied"));
        assert!(!is_success("busy"));
        assert!(!is_success(r#"{"error":"unknown","code":"api-off"}"#));
        // 无关对象不能被误判为已送达
        assert!(!is_success(r#"{"api":true}"#));
        assert!(!is_success("{}"));
    }
}
