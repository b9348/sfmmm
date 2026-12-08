//! 线路类环境变量的公共解析：云 API 基址（api.rs）与图床基址（db/cdn.rs）共用一套规则。
//! 只做字符串归一/拆分/去重，不持有任何全局状态。

/// 去掉首尾空白与末尾 `/`；空串视为未配置。
pub(crate) fn clean_base(raw: &str) -> Option<String> {
    let t = raw.trim().trim_end_matches('/');
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}

/// 运行时环境变量优先，其次构建期注入值；空值视为未配置。
pub(crate) fn env_value(name: &str, builtin: Option<&'static str>) -> Option<String> {
    std::env::var(name)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| builtin.map(str::to_string))
}

pub(crate) fn split_bases(raw: &str) -> Vec<String> {
    raw.split(',').filter_map(clean_base).collect()
}

pub(crate) fn push_unique(list: &mut Vec<String>, base: String) {
    if !list.iter().any(|existing| existing == &base) {
        list.push(base);
    }
}
