use super::*;

/// `POST /api/anime/resources {"q","limit"}` —— 五源搜索。
///
/// `limit` 是**防呆上限**，不是截断：RSS 给多少就是多少，前端自己分页。
/// 现版注释：「搜索的内容只给 40 条太少，我说有多少给多少，无非下边给翻页」。
pub async fn post_resources(
    State(st): State<Arc<crate::state::AppState>>,
    body: Bytes,
) -> Response {
    let b: Map<String, Value> = if body.is_empty() {
        Map::new()
    } else {
        serde_json::from_slice::<Value>(&body)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
    };
    let q = b
        .get("q")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let limit = b
        .get("limit")
        .and_then(Value::as_u64)
        .map(|v| v as usize)
        .unwrap_or(1000)
        .clamp(1, 1000);
    axum::Json(search_resources(st, &q, limit).await).into_response()
}

