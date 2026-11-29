//! CLI 输出：JSON 到 stdout，人类可读到 stderr；统一退出码。

use serde::Serialize;
use serde_json::json;

/// 退出码：0 成功 / 1 参数或业务错误 / 2 需要确认却未给 --yes。
pub const EXIT_OK: i32 = 0;
pub const EXIT_ERR: i32 = 1;
pub const EXIT_NEED_CONFIRM: i32 = 2;

/// 成功输出：json 模式单行到 stdout；否则消息到 stderr。
pub fn success(json_mode: bool, message: &str, data: serde_json::Value) {
    if json_mode {
        println!(
            "{}",
            json!({ "success": true, "message": message, "data": data })
        );
    } else {
        eprintln!("{message}");
    }
}

/// 失败输出：json 模式单行到 stdout（error），否则到 stderr。
pub fn fail(json_mode: bool, message: &str) {
    if json_mode {
        println!("{}", json!({ "success": false, "error": message }));
    } else {
        eprintln!("错误: {message}");
    }
}

/// 输出任意 JSON（用于 detail/list 等原样透传）。
pub fn data(json_mode: bool, message: &str, payload: serde_json::Value) {
    if json_mode {
        println!(
            "{}",
            json!({ "success": true, "message": message, "data": payload })
        );
    } else {
        // 人类模式美化输出，便于手动阅读
        match serde_json::to_string_pretty(&payload) {
            Ok(s) => println!("{s}"),
            Err(_) => println!("{payload}"),
        }
    }
}

/// 把可序列化结构转成 Value。
pub fn to_value<T: Serialize>(v: &T) -> serde_json::Value {
    serde_json::to_value(v).unwrap_or(json!(null))
}
