//! CLI 业务命令实现：复用 app_lib 的 db/api 命令，组合出发布流程。

use serde_json::{json, Value};
use std::path::PathBuf;

use crate::api;
use crate::cli::args::*;
use crate::cli::instructions;
use crate::cli::output;
use crate::cli_support::{self, Fingerprints};
use crate::db;

/// 当前登录 uid：env SFMMM_TOKEN 优先，否则读 GUI 的 token 文件；本地解出 uid。
fn current_uid() -> Result<u64, String> {
    let token = match std::env::var("SFMMM_TOKEN") {
        Ok(t) if !t.trim().is_empty() => t.trim().to_string(),
        _ => api::config_dir()
            .map(|d| d.join("api_token"))
            .and_then(|p| std::fs::read_to_string(p).ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "未登录：请先在 GUI 登录，或设置 SFMMM_TOKEN 环境变量".to_string())?,
    };
    cli_support::token_uid(&token)
        .filter(|uid| *uid > 0)
        .ok_or_else(|| "令牌无效或已过期，请重新登录".to_string())
}

/// 启动初始化：记录配置目录并恢复 GUI token，env 令牌覆盖。
pub fn init_auth() {
    let dir = cli_support::config_dir();
    api::init(dir);
    if let Ok(t) = std::env::var("SFMMM_TOKEN") {
        api::set_token(&t);
    }
}

// ── auth ──

pub fn auth_whoami(_args: &AuthArgs, json_mode: bool) -> i32 {
    match current_uid() {
        Ok(uid) => {
            output::success(json_mode, "当前用户", json!({ "user_id": uid }));
            output::EXIT_OK
        }
        Err(e) => {
            output::fail(json_mode, &e);
            output::EXIT_ERR
        }
    }
}

// ── mod 只读 ──

pub async fn mod_check(args: &CheckArgs, json_mode: bool) -> i32 {
    match db::db_check_mod_key(args.modkey.clone()).await {
        Ok(res) => {
            let exists = res
                .data
                .as_ref()
                .and_then(|d| d.get("exists"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            output::success(
                json_mode,
                if exists {
                    "mod_key 已存在"
                } else {
                    "mod_key 可用"
                },
                json!({ "mod_key": args.modkey, "exists": exists }),
            );
            output::EXIT_OK
        }
        Err(e) => {
            output::fail(json_mode, &e);
            output::EXIT_ERR
        }
    }
}

/// 按 mod_key 取详情对象（id 传 0，服务端用 mod_key 匹配）。
async fn fetch_detail(modkey: &str, lang: &str) -> Result<Value, String> {
    let uid = current_uid().ok();
    let res = db::db_get_mod_detail(
        0,
        Some(modkey.to_string()),
        Some(lang.to_string()),
        uid,
        None,
    )
    .await?;
    if !res.success {
        return Err(res.message);
    }
    res.data
        .as_ref()
        .and_then(|d| d.get("mod").cloned())
        .ok_or_else(|| "详情响应缺少 mod 字段".to_string())
}

pub async fn mod_detail(args: &DetailArgs, json_mode: bool) -> i32 {
    match fetch_detail(&args.modkey, &args.lang).await {
        Ok(modv) => {
            output::data(json_mode, "模组详情", modv);
            output::EXIT_OK
        }
        Err(e) => {
            output::fail(json_mode, &e);
            output::EXIT_ERR
        }
    }
}

pub async fn mod_list(args: &ListArgs, json_mode: bool) -> i32 {
    let uid = match current_uid() {
        Ok(u) => u,
        Err(e) => {
            output::fail(json_mode, &e);
            return output::EXIT_ERR;
        }
    };
    if args.mine {
        match db::db_list_my_mods(uid, Some(args.lang.clone()), Some(1), Some(100), None).await {
            Ok(res) => {
                output::data(
                    json_mode,
                    "我的模组",
                    json!({ "mods": res.mods.unwrap_or_default(), "total": res.total }),
                );
                output::EXIT_OK
            }
            Err(e) => {
                output::fail(json_mode, &e);
                output::EXIT_ERR
            }
        }
    } else {
        match db::db_list_mods(
            Some(args.lang.clone()),
            None,
            Some(1),
            Some(20),
            None,
            None,
            None,
            None,
            None,
        )
        .await
        {
            Ok(res) => {
                output::data(
                    json_mode,
                    "模组列表",
                    json!({ "mods": res.mods.unwrap_or_default(), "total": res.total }),
                );
                output::EXIT_OK
            }
            Err(e) => {
                output::fail(json_mode, &e);
                output::EXIT_ERR
            }
        }
    }
}

// ── mod 写 ──

/// 构造单语言 translations 数组（服务端要求 [{lang_code, name, ...}]）。
fn translation(
    lang: &str,
    name: &str,
    desc: &str,
    instructions: &str,
    changelog: &str,
    version: &str,
) -> Value {
    json!({
        "lang_code": lang,
        "name": name,
        "description": desc,
        "instructions": instructions,
        "instructions_format": "markdown",
        "changelog": changelog,
        "version": version,
    })
}

/// 从详情里取某语言的现有文本，供 update 时保留未指定的字段。
/// 服务端 `db_update_mod` 会用传入值覆盖全部文本字段，不传就会清空，
/// 所以这里把现有值作为兜底，只用 CLI 显式给出的参数覆盖。
struct ExistingTranslation {
    name: String,
    description: String,
    instructions: String,
    changelog: String,
}

fn existing_translation(detail: &Value, lang: &str) -> ExistingTranslation {
    let empty = ExistingTranslation {
        name: String::new(),
        description: String::new(),
        instructions: String::new(),
        changelog: String::new(),
    };
    let Some(t) = detail.get("translations").and_then(|m| m.get(lang)) else {
        return empty;
    };
    ExistingTranslation {
        name: detail
            .get("display_name")
            .and_then(|v| v.as_str())
            .or_else(|| t.get("name").and_then(|v| v.as_str()))
            .unwrap_or("")
            .to_string(),
        description: t
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        instructions: t
            .get("instructions")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        changelog: t
            .get("changelog")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
    }
}

pub async fn mod_create(args: &ModCreateArgs, json_mode: bool) -> i32 {
    if !args.yes {
        output::fail(
            json_mode,
            &format!(
                "这是写操作；确认后请加 --yes。将创建模组：{}（{}）",
                args.key, args.lang
            ),
        );
        return output::EXIT_NEED_CONFIRM;
    }
    let uid = match current_uid() {
        Ok(u) => u,
        Err(e) => {
            output::fail(json_mode, &e);
            return output::EXIT_ERR;
        }
    };
    let cat = match cli_support_cat(&args.category) {
        Ok(c) => c,
        Err(e) => {
            output::fail(json_mode, &e);
            return output::EXIT_ERR;
        }
    };
    let loaded = match instructions::load(
        args.instructions.as_deref(),
        args.instructions_file.as_deref(),
    ) {
        Ok(l) => l,
        Err(e) => {
            output::fail(json_mode, &e);
            return output::EXIT_ERR;
        }
    };
    let raw_instructions = loaded.as_ref().map(|l| l.text.as_str()).unwrap_or("");
    let has_images = match loaded.as_ref() {
        Some(l) => match instructions::validate_local_images(&l.text, &l.base_dir) {
            Ok(v) => v,
            Err(e) => {
                output::fail(json_mode, &e);
                return output::EXIT_ERR;
            }
        },
        None => false,
    };
    let desc = args.desc.as_deref().unwrap_or("");

    // 没有本地图片：一次创建即可。
    if !has_images {
        let trans = vec![translation(
            &args.lang,
            &args.name,
            desc,
            raw_instructions,
            "",
            "1.0.0",
        )];
        return match db::db_create_mod(
            uid,
            args.key.clone(),
            trans,
            Some(cat),
            Some(args.original),
            Some(args.resolved_sfm_content().unwrap_or(true)),
        )
        .await
        {
            Ok(res) => {
                if !res.success {
                    output::fail(json_mode, &res.message);
                    return output::EXIT_ERR;
                }
                output::success(json_mode, "模组已创建", res.data.unwrap_or(json!({})));
                output::EXIT_OK
            }
            Err(e) => {
                output::fail(json_mode, &e);
                output::EXIT_ERR
            }
        };
    }

    // 有本地图片：先创建说明为空的记录拿到 mod_id（图片上传目录需要 mod_id），
    // 上传成功后补一次 update 写入最终说明。与 GUI 新建流程一致。
    let trans = vec![translation(&args.lang, &args.name, desc, "", "", "1.0.0")];
    let created = match db::db_create_mod(
        uid,
        args.key.clone(),
        trans,
        Some(cat.clone()),
        Some(args.original),
        Some(args.resolved_sfm_content().unwrap_or(true)),
    )
    .await
    {
        Ok(res) if res.success => res,
        Ok(res) => {
            output::fail(json_mode, &res.message);
            return output::EXIT_ERR;
        }
        Err(e) => {
            output::fail(json_mode, &e);
            return output::EXIT_ERR;
        }
    };
    let mod_id = match created
        .data
        .as_ref()
        .and_then(|d| d.get("mod_id"))
        .and_then(Value::as_u64)
    {
        Some(id) => id,
        None => {
            output::fail(json_mode, "创建响应缺少 mod_id");
            return output::EXIT_ERR;
        }
    };
    let base_dir = match loaded.as_ref() {
        Some(l) => l.base_dir.clone(),
        None => {
            output::fail(json_mode, "内部错误：缺少说明图片基准目录");
            return output::EXIT_ERR;
        }
    };
    let resolved =
        match instructions::resolve_images(raw_instructions, &base_dir, mod_id, &args.lang).await {
            Ok(r) => r,
            Err(e) => {
                output::fail(
                    json_mode,
                    &format!(
                        "模组已创建（mod_id={mod_id}），但说明图片上传失败：{e}。\
                     记录保留、说明为空；修复后可用 mod update 重试。"
                    ),
                );
                return output::EXIT_ERR;
            }
        };
    let trans = vec![translation(
        &args.lang,
        &args.name,
        desc,
        &resolved.markdown,
        "",
        "1.0.0",
    )];
    let updated = db::db_update_mod(
        mod_id,
        uid,
        Some(cat),
        trans,
        Some(args.original),
        Some(args.resolved_sfm_content().unwrap_or(true)),
        Some(args.key.clone()),
        Some(false),
    )
    .await;
    match updated {
        Ok(res) if res.success => {
            output::success(json_mode, "模组已创建", json!({ "mod_id": mod_id }));
            output::EXIT_OK
        }
        Ok(res) => {
            instructions::delete_uploaded_images(&resolved.uploaded).await;
            output::fail(
                json_mode,
                &format!(
                    "模组已创建（mod_id={mod_id}），但说明写入失败：{}；已上传的图片已回滚。",
                    res.message
                ),
            );
            output::EXIT_ERR
        }
        Err(e) => {
            instructions::delete_uploaded_images(&resolved.uploaded).await;
            output::fail(
                json_mode,
                &format!(
                    "模组已创建（mod_id={mod_id}），但说明写入失败：{e}；已上传的图片已回滚。"
                ),
            );
            output::EXIT_ERR
        }
    }
}

/// 校验并规范化 category（沙箱外也走 cli_support 的 sanitize 口径）。
fn cli_support_cat(raw: &str) -> Result<String, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "v1" | "v2" | "dll" | "composite" => Ok(raw.trim().to_ascii_lowercase()),
        _ => Err(format!("未知分类：{raw}（有效值：v1/v2/dll/composite）")),
    }
}

pub async fn mod_update(args: &ModUpdateArgs, json_mode: bool) -> i32 {
    if !args.yes {
        output::fail(
            json_mode,
            &format!(
                "这是写操作；确认后请加 --yes。将更新模组：{}（{}）",
                args.modkey, args.lang
            ),
        );
        return output::EXIT_NEED_CONFIRM;
    }
    let uid = match current_uid() {
        Ok(u) => u,
        Err(e) => {
            output::fail(json_mode, &e);
            return output::EXIT_ERR;
        }
    };
    // 取现有详情：确认存在、拿到现有名称作为缺省、确认分类。
    let detail = match fetch_detail(&args.modkey, &args.lang).await {
        Ok(d) => d,
        Err(e) => {
            output::fail(json_mode, &e);
            return output::EXIT_ERR;
        }
    };
    let mod_id = detail
        .get("id")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| "详情缺少 id".to_string());
    let mod_id = match mod_id {
        Ok(v) => v,
        Err(e) => {
            output::fail(json_mode, &e);
            return output::EXIT_ERR;
        }
    };
    let existing_name = detail
        .get("display_name")
        .and_then(|v| v.as_str())
        .unwrap_or(&args.modkey)
        .to_string();
    let existing_version = detail
        .get("version")
        .and_then(|v| v.as_str())
        .unwrap_or("1.0.0")
        .to_string();
    let name = args.name.as_deref().unwrap_or(&existing_name);
    let version = args.version.as_deref().unwrap_or(&existing_version);
    let existing = existing_translation(&detail, &args.lang);
    let desc = args.desc.as_deref().unwrap_or(&existing.description);
    let cat = match args.category.as_deref() {
        Some(c) => match cli_support_cat(c) {
            Ok(v) => Some(v),
            Err(e) => {
                output::fail(json_mode, &e);
                return output::EXIT_ERR;
            }
        },
        None => None,
    };
    let loaded = match instructions::load(
        args.instructions.as_deref(),
        args.instructions_file.as_deref(),
    ) {
        Ok(l) => l,
        Err(e) => {
            output::fail(json_mode, &e);
            return output::EXIT_ERR;
        }
    };
    let base_dir = loaded.as_ref().map(|l| l.base_dir.clone());
    let raw_instructions = loaded
        .as_ref()
        .map(|l| l.text.clone())
        .unwrap_or_else(|| existing.instructions.clone());
    let mut uploaded: Vec<String> = Vec::new();
    let has_images = match base_dir.as_ref() {
        Some(base) => match instructions::validate_local_images(&raw_instructions, base) {
            Ok(v) => v,
            Err(e) => {
                output::fail(json_mode, &e);
                return output::EXIT_ERR;
            }
        },
        None => false,
    };
    let final_instructions = if has_images {
        let base = match base_dir.as_ref() {
            Some(base) => base,
            None => {
                output::fail(json_mode, "内部错误：缺少说明图片基准目录");
                return output::EXIT_ERR;
            }
        };
        match instructions::resolve_images(&raw_instructions, base, mod_id, &args.lang).await {
            Ok(resolved) => {
                uploaded = resolved.uploaded;
                resolved.markdown
            }
            Err(e) => {
                output::fail(json_mode, &e);
                return output::EXIT_ERR;
            }
        }
    } else {
        raw_instructions
    };
    let trans = vec![translation(
        &args.lang,
        name,
        desc,
        &final_instructions,
        &existing.changelog,
        version,
    )];
    match db::db_update_mod(
        mod_id,
        uid,
        cat,
        trans,
        args.original,
        args.resolved_sfm_content(),
        Some(args.modkey.clone()),
        Some(false),
    )
    .await
    {
        Ok(res) => {
            if !res.success {
                instructions::delete_uploaded_images(&uploaded).await;
                output::fail(json_mode, &res.message);
                return output::EXIT_ERR;
            }
            instructions::cleanup_removed_images(&existing.instructions, &final_instructions).await;
            output::success(json_mode, "模组已更新", json!({ "mod_id": mod_id }));
            output::EXIT_OK
        }
        Err(e) => {
            instructions::delete_uploaded_images(&uploaded).await;
            output::fail(json_mode, &e);
            output::EXIT_ERR
        }
    }
}

/// publish 的预览与执行入口。
pub async fn mod_publish(args: &ModPublishArgs, json_mode: bool, is_short: bool) -> i32 {
    let _ = is_short;
    // 位置参数或 -m 短标志二选一。
    let modkey = match args.resolved_modkey() {
        Ok(k) => k.to_string(),
        Err(e) => {
            output::fail(json_mode, &e);
            return output::EXIT_ERR;
        }
    };
    // 确认闸门：无 --yes 只打印预览，退出码 2。
    if !args.yes {
        let preview = json!({
            "action": "publish",
            "mod_key": modkey,
            "lang": args.lang,
            "category": args.category,
            "version": args.version,
            "original": args.original,
            "is_sfm": args.resolved_sfm_content(),
            "instructions_file": args.instructions_file,
            "sources": args.sources,
            "files": args.files,
        });
        output::fail(
            json_mode,
            &format!("这是写操作；确认后请加 --yes。预览：{preview}"),
        );
        return output::EXIT_NEED_CONFIRM;
    }

    let uid = match current_uid() {
        Ok(u) => u,
        Err(e) => {
            output::fail(json_mode, &e);
            return output::EXIT_ERR;
        }
    };
    let cat = match cli_support_cat(&args.category) {
        Ok(c) => c,
        Err(e) => {
            output::fail(json_mode, &e);
            return output::EXIT_ERR;
        }
    };

    // 1. 查详情判断 create or update。
    let detail = fetch_detail(&modkey, &args.lang).await.ok();
    let existing = detail
        .as_ref()
        .map(|d| existing_translation(d, &args.lang))
        .unwrap_or(ExistingTranslation {
            name: String::new(),
            description: String::new(),
            instructions: String::new(),
            changelog: String::new(),
        });
    let (mod_id, existing_file_hash) = match &detail {
        Some(d) => (
            d.get("id").and_then(|v| v.as_u64()).unwrap_or(0),
            d.get("files")
                .and_then(|f| f.as_array())
                .and_then(|arr| {
                    arr.iter().find(|f| {
                        f.get("lang_code").and_then(|v| v.as_str()) == Some(args.lang.as_str())
                    })
                })
                .and_then(|f| {
                    f.get("file_hash")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                }),
        ),
        None => (0, None),
    };

    // 2. 确定文件来源：zip 或本地目录/多文件打包。
    let (zip_path, tmp_dir): (PathBuf, Option<PathBuf>) = if !args.files.is_empty() {
        if args.files.len() != 1 {
            output::fail(json_mode, "预打包模式只接受一个 --file zip");
            return output::EXIT_ERR;
        }
        let p = PathBuf::from(&args.files[0]);
        if !p.is_file() {
            output::fail(json_mode, &format!("文件不存在：{}", p.display()));
            return output::EXIT_ERR;
        }
        (p, None)
    } else if !args.sources.is_empty() {
        let dir = std::env::temp_dir().join(format!("sfmmm-cli-{}", uuid::Uuid::new_v4()));
        let zip = dir.join("package.zip");
        match cli_support::pack_local_sources(
            &args.sources,
            &cat,
            &modkey,
            args.game_path.as_deref(),
            &zip,
        ) {
            Ok(_) => (zip, Some(dir)),
            Err(e) => {
                output::fail(json_mode, &e);
                return output::EXIT_ERR;
            }
        }
    } else {
        output::fail(json_mode, "必须提供 --file <zip> 或 --source <dir>");
        return output::EXIT_NEED_CONFIRM;
    };

    // 3. 计算指纹。
    let fp: Fingerprints = match cli_support::zip_fingerprints(&zip_path, &cat, &modkey) {
        Ok(f) => f,
        Err(e) => {
            output::fail(json_mode, &e);
            let _ = tmp_dir.as_ref().map(|d| std::fs::remove_dir_all(d));
            return output::EXIT_ERR;
        }
    };

    let result = publish_inner(
        args,
        &modkey,
        uid,
        mod_id,
        &cat,
        &zip_path,
        &fp,
        &existing,
        existing_file_hash.as_deref(),
    )
    .await;

    if let Some(dir) = tmp_dir {
        let _ = std::fs::remove_dir_all(dir);
    }
    match result {
        Ok(v) => {
            output::success(json_mode, "发布完成", v);
            output::EXIT_OK
        }
        Err(e) => {
            output::fail(json_mode, &e);
            output::EXIT_ERR
        }
    }
}

async fn publish_inner(
    args: &ModPublishArgs,
    modkey: &str,
    uid: u64,
    mut mod_id: u64,
    cat: &str,
    zip_path: &PathBuf,
    fp: &Fingerprints,
    existing: &ExistingTranslation,
    existing_file_hash: Option<&str>,
) -> Result<Value, String> {
    // 说明文本与本地图片基准目录：--instructions / --instructions-file 优先，
    // 未传时沿用该语言现有说明（不会因为发布文件而清空正文）。
    let loaded = instructions::load(
        args.instructions.as_deref(),
        args.instructions_file.as_deref(),
    )?;
    let base_dir = loaded.as_ref().map(|l| l.base_dir.clone());
    let raw_instructions = loaded
        .as_ref()
        .map(|l| l.text.clone())
        .unwrap_or_else(|| existing.instructions.clone());
    let has_images = match base_dir.as_ref() {
        Some(base) => instructions::validate_local_images(&raw_instructions, base)?,
        None => false,
    };

    // create or update 模组信息（只处理目标语言）。
    if mod_id == 0 {
        let name = args.name.clone().unwrap_or_else(|| {
            zip_path
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| modkey.to_string())
        });
        let desc = args.desc.as_deref().unwrap_or("");
        // 有本地图片时先建说明为空的记录，拿到 mod_id 后再上传并补写说明。
        let create_instructions = if has_images {
            ""
        } else {
            raw_instructions.as_str()
        };
        let trans = vec![translation(
            &args.lang,
            &name,
            desc,
            create_instructions,
            "",
            &args.version,
        )];
        let res = db::db_create_mod(
            uid,
            modkey.to_string(),
            trans,
            Some(cat.to_string()),
            Some(args.original.unwrap_or(false)),
            Some(args.resolved_sfm_content().unwrap_or(true)),
        )
        .await?;
        if !res.success {
            return Err(res.message);
        }
        mod_id = res
            .data
            .as_ref()
            .and_then(|d| d.get("mod_id"))
            .and_then(|v| v.as_u64())
            .ok_or_else(|| "创建响应缺少 mod_id".to_string())?;

        if has_images {
            let base = base_dir
                .as_ref()
                .ok_or_else(|| "内部错误：缺少说明图片基准目录".to_string())?;
            let resolved =
                instructions::resolve_images(&raw_instructions, base, mod_id, &args.lang).await?;
            let trans = vec![translation(
                &args.lang,
                &name,
                desc,
                &resolved.markdown,
                "",
                &args.version,
            )];
            match db::db_update_mod(
                mod_id,
                uid,
                Some(cat.to_string()),
                trans,
                args.original,
                args.resolved_sfm_content(),
                Some(modkey.to_string()),
                Some(false),
            )
            .await
            {
                Ok(res) if res.success => {}
                Ok(res) => {
                    instructions::delete_uploaded_images(&resolved.uploaded).await;
                    return Err(format!(
                        "模组已创建（mod_id={mod_id}），但说明写入失败：{}；已上传的图片已回滚。",
                        res.message
                    ));
                }
                Err(e) => {
                    instructions::delete_uploaded_images(&resolved.uploaded).await;
                    return Err(format!(
                        "模组已创建（mod_id={mod_id}），但说明写入失败：{e}；已上传的图片已回滚。"
                    ));
                }
            }
        }
    } else {
        let name = args.name.clone().unwrap_or_else(|| {
            if existing.name.is_empty() {
                modkey.to_string()
            } else {
                existing.name.clone()
            }
        });
        let desc = args.desc.as_deref().unwrap_or(&existing.description);
        let mut uploaded: Vec<String> = Vec::new();
        let final_instructions = if has_images {
            let base = base_dir
                .as_ref()
                .ok_or_else(|| "内部错误：缺少说明图片基准目录".to_string())?;
            let resolved =
                instructions::resolve_images(&raw_instructions, base, mod_id, &args.lang).await?;
            uploaded = resolved.uploaded;
            resolved.markdown
        } else {
            raw_instructions.clone()
        };
        let trans = vec![translation(
            &args.lang,
            &name,
            desc,
            &final_instructions,
            &existing.changelog,
            &args.version,
        )];
        match db::db_update_mod(
            mod_id,
            uid,
            Some(cat.to_string()),
            trans,
            args.original,
            args.resolved_sfm_content(),
            Some(modkey.to_string()),
            Some(false),
        )
        .await
        {
            Ok(res) if res.success => {
                instructions::cleanup_removed_images(&existing.instructions, &final_instructions)
                    .await;
            }
            Ok(res) => {
                instructions::delete_uploaded_images(&uploaded).await;
                return Err(res.message);
            }
            Err(e) => {
                instructions::delete_uploaded_images(&uploaded).await;
                return Err(e);
            }
        }
    }

    // 幂等：file_hash 相同则跳过上传。
    if existing_file_hash == Some(fp.file_hash.as_str()) {
        return Ok(json!({
            "mod_id": mod_id,
            "lang": args.lang,
            "skipped": true,
            "reason": "file_hash 未变化",
            "file_hash": fp.file_hash,
        }));
    }

    // 上传：走 presign → PUT → complete，绑定归属。
    let file_name = zip_path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "mod.zip".into());
    let folder = format!("sfm/{}/{}/{}", mod_id, args.lang, args.version);
    let upload = api::upload_file(
        zip_path.to_string_lossy().to_string(),
        file_name.clone(),
        folder,
        Some("telegram".into()),
        None,
        None,
        None,
    )
    .await?;
    let public_url = upload
        .data
        .as_ref()
        .and_then(|d| {
            d.get("public_url")
                .or_else(|| d.get("url"))
                .or_else(|| d.get("src"))
        })
        .and_then(|v| v.as_str())
        .ok_or_else(|| "上传响应缺少 public_url".to_string())?
        .to_string();

    // 写文件记录。
    let res = db::db_save_mod_file(
        mod_id,
        uid,
        args.lang.clone(),
        public_url.clone(),
        file_name,
        fp.file_size,
        fp.file_hash.clone(),
        Some(args.version.clone()),
        Some(fp.manifest.clone()),
        Some(fp.file_hashes.clone()),
    )
    .await?;
    if !res.success {
        return Err(res.message);
    }
    Ok(json!({
        "mod_id": mod_id,
        "lang": args.lang,
        "file_url": public_url,
        "file_hash": fp.file_hash,
        "version": args.version,
    }))
}

// ── 删除 ──

pub async fn mod_delete(args: &DeleteArgs, json_mode: bool) -> i32 {
    if !args.yes {
        output::fail(
            json_mode,
            &format!(
                "这是不可逆的删除操作；确认后请加 --yes。将删除模组：{}",
                args.modkey
            ),
        );
        return output::EXIT_NEED_CONFIRM;
    }
    let uid = match current_uid() {
        Ok(u) => u,
        Err(e) => {
            output::fail(json_mode, &e);
            return output::EXIT_ERR;
        }
    };
    let detail = match fetch_detail(&args.modkey, "zh").await {
        Ok(d) => d,
        Err(e) => {
            output::fail(json_mode, &e);
            return output::EXIT_ERR;
        }
    };
    let mod_id = detail
        .get("id")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| "详情缺少 id".to_string());
    let mod_id = match mod_id {
        Ok(v) => v,
        Err(e) => {
            output::fail(json_mode, &e);
            return output::EXIT_ERR;
        }
    };
    match db::db_delete_mod(mod_id, uid).await {
        Ok(res) => {
            if !res.success {
                output::fail(json_mode, &res.message);
                return output::EXIT_ERR;
            }
            output::success(json_mode, "模组已删除", json!({ "mod_id": mod_id }));
            output::EXIT_OK
        }
        Err(e) => {
            output::fail(json_mode, &e);
            output::EXIT_ERR
        }
    }
}

pub async fn file_delete(args: &FileDeleteArgs, json_mode: bool) -> i32 {
    if !args.yes {
        output::fail(
            json_mode,
            &format!(
                "这是不可逆的删除操作；确认后请加 --yes。将删除 {} 的 {} 语言文件",
                args.modkey, args.lang
            ),
        );
        return output::EXIT_NEED_CONFIRM;
    }
    let uid = match current_uid() {
        Ok(u) => u,
        Err(e) => {
            output::fail(json_mode, &e);
            return output::EXIT_ERR;
        }
    };
    let detail = match fetch_detail(&args.modkey, &args.lang).await {
        Ok(d) => d,
        Err(e) => {
            output::fail(json_mode, &e);
            return output::EXIT_ERR;
        }
    };
    let mod_id = detail
        .get("id")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| "详情缺少 id".to_string());
    let mod_id = match mod_id {
        Ok(v) => v,
        Err(e) => {
            output::fail(json_mode, &e);
            return output::EXIT_ERR;
        }
    };
    match db::db_delete_mod_file(mod_id, uid, args.lang.clone(), None).await {
        Ok(res) => {
            if !res.success {
                output::fail(json_mode, &res.message);
                return output::EXIT_ERR;
            }
            output::success(
                json_mode,
                "文件已删除",
                json!({ "mod_id": mod_id, "lang": args.lang }),
            );
            output::EXIT_OK
        }
        Err(e) => {
            output::fail(json_mode, &e);
            output::EXIT_ERR
        }
    }
}
