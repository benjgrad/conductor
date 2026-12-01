//! ADR-0047 (Rust only): the outcome server's `save_memory` tool hands one user-level memory here,
//! and the daemon posts it to the orchestrator (POST `/api/daemon/sessions/<session>/memories`, its
//! machine credential, JSON). The orchestrator stores it for the session's account and puts it in
//! the prompt of that user's later agents; nothing is written on this machine, so the edit guard
//! is unchanged. The tool is listed only for a state with the `memory` tool alias.

use conductor_protocol::{
    DAEMON_AUTH_HEADER, MEMORY_BODY_MAX_BYTES, MEMORY_DESCRIPTION_MAX, MEMORY_NAME_MAX,
    auth::daemon_auth_header_value,
};
use serde_json::{Value, json};

use super::upload::{AttachTarget, UPLOAD_TIMEOUT};

/// What `save_memory` was called with (already bounded by `check`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SaveMemoryRequest {
    pub name: String,
    pub description: String,
    pub body: String,
}

/// The shared schema's slug: lowercase letters, digits and inner dashes.
fn is_slug(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !name.starts_with('-')
        && !name.ends_with('-')
}

/// The arguments' bounds (as `SaveMemoryRequestSchema`), checked before anything is sent: Err =
/// the text for the agent.
pub fn check(req: &SaveMemoryRequest) -> Result<(), String> {
    if !is_slug(&req.name) || req.name.len() > MEMORY_NAME_MAX {
        return Err(format!(
            "name: a lowercase slug (letters, digits, dashes), 1 to {MEMORY_NAME_MAX} characters"
        ));
    }
    let description = req.description.trim();
    if description.is_empty() || description.encode_utf16().count() > MEMORY_DESCRIPTION_MAX {
        return Err(format!(
            "description: 1 to {MEMORY_DESCRIPTION_MAX} characters"
        ));
    }
    if req.body.trim().is_empty() {
        return Err("body: what to remember".into());
    }
    if req.body.len() > MEMORY_BODY_MAX_BYTES {
        return Err(format!(
            "the body is {} bytes; at most {MEMORY_BODY_MAX_BYTES} (keep it to what later agents need)",
            req.body.len()
        ));
    }
    Ok(())
}

/// The agent-readable text for a refused save.
fn refusal(status: u16, body: &str) -> String {
    let message = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v["error"]["message"].as_str().map(String::from));
    match (status, message) {
        (404, _) => "the conductor server doesn't take memories for this session (it may be an older server, or the session has ended)".into(),
        (401, _) => "the conductor server refused this machine's credential".into(),
        (_, Some(m)) => format!("the conductor server refused it ({status}): {m}"),
        (_, None) => format!("the conductor server answered HTTP {status}"),
    }
}

/// Save the memory for the target session's user. Ok: the text for the agent.
pub async fn save(
    client: &reqwest::Client,
    target: &AttachTarget,
    req: &SaveMemoryRequest,
) -> Result<String, String> {
    check(req)?;
    let url = target
        .base
        .join(&format!(
            "api/daemon/sessions/{}/memories",
            super::upload::encode_uri_component(&target.session_id)
        ))
        .map_err(|e| format!("bad URL: {e}"))?;
    let body = json!({
        "name": req.name,
        "description": req.description.trim(),
        "body": req.body,
    });
    let mut r = client
        .post(url)
        .timeout(UPLOAD_TIMEOUT)
        .header("content-type", "application/json")
        .body(body.to_string());
    if let Some(c) = &target.credential {
        r = r.header(DAEMON_AUTH_HEADER, daemon_auth_header_value(c));
    }
    // A save is an upsert by name, but one try is enough: the agent can call again.
    let res = r
        .send()
        .await
        .map_err(|e| format!("the save failed: {e}"))?;
    let status = res.status().as_u16();
    let text = res.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(refusal(status, &text));
    }
    let v: Value = serde_json::from_str(&text).map_err(|_| "the server's answer was not JSON")?;
    let verb = if v["updated"].as_bool() == Some(true) {
        "Updated"
    } else {
        "Saved"
    };
    Ok(format!(
        "{verb} memory \"{}\". This user's later agents get it in their prompt, on any ticket and machine; no other user sees it.",
        req.name
    ))
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use axum::Router;
    use axum::extract::State;
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::post;
    use reqwest::Url;

    use super::*;

    fn req(name: &str, body: &str) -> SaveMemoryRequest {
        SaveMemoryRequest {
            name: name.into(),
            description: "How local feature flags work".into(),
            body: body.into(),
        }
    }

    #[test]
    fn checks_the_bounds_before_sending() {
        assert!(check(&req("local-feature-flags", "Set them locally.")).is_ok());
        assert!(check(&req("a1", "x")).is_ok());
        for bad in ["", "Upper", "has space", "-lead", "trail-", "../etc", "a_b"] {
            assert!(check(&req(bad, "x")).is_err(), "{bad}");
        }
        assert!(check(&req(&"a".repeat(MEMORY_NAME_MAX + 1), "x")).is_err());
        assert!(check(&req("ok", "  \n")).is_err());
        assert!(check(&req("ok", &"x".repeat(MEMORY_BODY_MAX_BYTES))).is_ok());
        assert!(check(&req("ok", &"x".repeat(MEMORY_BODY_MAX_BYTES + 1))).is_err());
        assert!(
            check(&SaveMemoryRequest {
                description: " ".into(),
                ..req("ok", "x")
            })
            .is_err()
        );
    }

    type Seen = Arc<Mutex<Vec<(String, Option<String>, Value)>>>;

    async fn stub(status: StatusCode, answer: &'static str) -> (Url, Seen) {
        let seen: Seen = Arc::default();
        let app = Router::new()
            .route(
                "/api/daemon/sessions/{id}/memories",
                post(
                    move |State(seen): State<Seen>,
                          axum::extract::Path(id): axum::extract::Path<String>,
                          headers: HeaderMap,
                          body: String| async move {
                        let auth = headers
                            .get("authorization")
                            .map(|v| v.to_str().unwrap_or_default().to_string());
                        seen.lock().unwrap().push((
                            id,
                            auth,
                            serde_json::from_str(&body).unwrap_or(Value::Null),
                        ));
                        (status, answer)
                    },
                ),
            )
            .with_state(seen.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (Url::parse(&format!("http://{addr}/")).unwrap(), seen)
    }

    fn target(base: Url) -> AttachTarget {
        AttachTarget {
            base,
            credential: Some("cred-1".into()),
            session_id: "s-1".into(),
            roots: vec![],
        }
    }

    #[tokio::test]
    async fn posts_the_memory_with_the_credential() {
        let (base, seen) = stub(
            StatusCode::CREATED,
            r#"{"id":"m","name":"flags","updated":true}"#,
        )
        .await;
        let text = save(
            &reqwest::Client::new(),
            &target(base),
            &req("flags", "Set them."),
        )
        .await
        .unwrap();
        assert!(text.starts_with("Updated memory \"flags\""), "{text}");
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].0, "s-1");
        assert!(seen[0].1.as_deref().unwrap_or_default().contains("cred-1"));
        assert_eq!(
            seen[0].2,
            json!({"name": "flags", "description": "How local feature flags work", "body": "Set them."})
        );
    }

    #[tokio::test]
    async fn a_refusal_is_agent_readable_text() {
        let (base, _) = stub(
            StatusCode::CONFLICT,
            r#"{"error":{"code":"memory_limit","message":"this user already has 100 memories"}}"#,
        )
        .await;
        let err = save(&reqwest::Client::new(), &target(base), &req("x", "y"))
            .await
            .unwrap_err();
        assert!(err.contains("already has 100 memories"), "{err}");
    }
}
