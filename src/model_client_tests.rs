use super::*;
use serde_json::{Value, json};
use std::{
    io::{Read, Write},
    net::TcpListener,
    thread,
    time::Instant,
};

fn block<F: std::future::Future>(f: F) -> F::Output {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(f)
}
fn schema() -> Value {
    json!({"source":"json","rows":2,"fields":["书名","价格"],"choices":[
        {"name":"title","mode":"text","hits":2},{"name":"pricing.now","mode":"text","hits":1}
    ]})
}
fn evidence() -> Evidence {
    serde_json::from_value(schema()).unwrap()
}
fn profile(protocol: Protocol, port: u16) -> Connection {
    let path = match protocol {
        Protocol::Ollama => "/",
        Protocol::Gemini => "/v1beta/",
        _ => "/v1/",
    };
    // Test-only synthetic loopback path; protocol endpoints with credentials
    // are HTTPS-only in normal profile configuration.
    Connection {
        id: "never-stored".into(),
        label: "synthetic".into(),
        protocol,
        endpoint: format!("http://127.0.0.1:{port}{path}"),
        models: vec!["model-x".into()],
    }
}
fn reply(p: Protocol, text: &str, stop: &str) -> Value {
    match p {
        Protocol::Openai => {
            json!({"model":"model-x","choices":[{"index":0,"message":{"role":"assistant","content":text},"finish_reason":stop}]})
        }
        Protocol::Anthropic => {
            json!({"type":"message","role":"assistant","model":"model-x","content":[{"type":"text","text":text}],"stop_reason":stop})
        }
        Protocol::Gemini => {
            json!({"candidates":[{"content":{"role":"model","parts":[{"text":text}]},"finishReason":stop}]})
        }
        Protocol::Ollama => {
            json!({"model":"model-x","message":{"role":"assistant","content":text},"done":true,"done_reason":stop})
        }
    }
}
fn server(replies: Vec<(u16, String, u64)>) -> (u16, thread::JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    listener.set_nonblocking(true).unwrap();
    (
        port,
        thread::spawn(move || {
            let mut events = vec![];
            for (status, body, sleep) in replies {
                let start = Instant::now();
                let mut s = loop {
                    if let Ok((stream, _)) = listener.accept() {
                        break stream;
                    }
                    assert!(
                        start.elapsed() < Duration::from_secs(5),
                        "fixture did not receive expected request"
                    );
                    thread::sleep(Duration::from_millis(3));
                };
                s.set_nonblocking(false).unwrap();
                s.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
                let mut data = vec![];
                let mut buf = [0u8; 2048];
                loop {
                    let n = s.read(&mut buf).unwrap();
                    assert!(n != 0 && data.len() < 32000);
                    data.extend_from_slice(&buf[..n]);
                    let Some(end) = data.windows(4).position(|s| s == b"\r\n\r\n") else {
                        continue;
                    };
                    let header = std::str::from_utf8(&data[..end])
                        .unwrap()
                        .to_ascii_lowercase();
                    let length = header
                        .lines()
                        .find_map(|s| s.strip_prefix("content-length: "))
                        .map(|s| s.parse::<usize>().unwrap())
                        .unwrap_or(0);
                    if data.len() >= end + 4 + length {
                        break;
                    }
                }
                events.push(String::from_utf8(data).unwrap());
                thread::sleep(Duration::from_millis(sleep));
                let _ = write!(
                    s,
                    "HTTP/1.1 {status} Fake\r\nLocation: /another\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
            events
        }),
    )
}
fn ok(body: &str) -> (u16, String, u64) {
    (200, body.to_owned(), 0)
}

fn unpack(req: &str) -> (&str, Value) {
    let (h, b) = req.split_once("\r\n\r\n").unwrap();
    (h, serde_json::from_str(b).unwrap())
}

#[test]
fn sends_exact_sdk_native_wire_protocol_and_only_reviewed_evidence() {
    for (p, path, auth, stop) in [
        (
            Protocol::Openai,
            "/v1/chat/completions",
            "authorization: bearer fixture-key",
            "stop",
        ),
        (
            Protocol::Anthropic,
            "/v1/messages",
            "x-api-key: fixture-key",
            "end_turn",
        ),
        (
            Protocol::Gemini,
            "/v1beta/models/model-x:generateContent",
            "x-goog-api-key: fixture-key",
            "STOP",
        ),
        (Protocol::Ollama, "/api/chat", "", "stop"),
    ] {
        let body = reply(p, r#"{"picks":[1,2]}"#, stop).to_string();
        let (port, track) = server(vec![ok(&body)]);
        let result = block(run(
            &profile(p, port),
            "model-x",
            (p != Protocol::Ollama).then_some("fixture-key"),
            &evidence(),
            Duration::from_secs(2),
        ))
        .unwrap_or_else(|err| panic!("{p:?}: {err}"));
        assert_eq!(result.picks, [1, 2]);
        let track = track.join().unwrap();
        assert_eq!(track.len(), 1);
        let (head, data) = unpack(&track[0]);
        assert!(
            head.starts_with(&format!("POST {path} ")),
            "{p:?}: wrong request"
        );
        let head = head.to_ascii_lowercase();
        if auth.is_empty() {
            assert!(
                !head.contains("authorization")
                    && !head.contains("x-api-key")
                    && !head.contains("fixture-key")
            );
        } else {
            assert!(
                head.lines().any(|line| line == auth),
                "{p:?}: wrong auth header"
            );
            if p == Protocol::Anthropic {
                assert!(head.contains("anthropic-version:"));
            }
        }
        let user = if p == Protocol::Gemini {
            assert!(data["tools"].is_null());
            data["contents"][0]["parts"][0]["text"].as_str().unwrap()
        } else {
            assert_eq!(data["model"], "model-x");
            assert!(data["tools"].is_null());
            let row = data["messages"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["role"] == "user")
                .unwrap();
            row["content"]
                .as_str()
                .or_else(|| row["content"][0]["text"].as_str())
                .unwrap()
        };
        assert_eq!(serde_json::from_str::<Value>(user).unwrap(), schema());
        assert!(!data.to_string().contains("fixture-key"));
    }
}

#[test]
fn no_redirect_retries_or_remote_error_content() {
    for status in [302, 401, 429, 503] {
        let (port, track) = server(vec![(status, "synthetic remote secrets".into(), 0)]);
        let err = block(run(
            &profile(Protocol::Openai, port),
            "model-x",
            Some("fixture-key"),
            &evidence(),
            Duration::from_secs(2),
        ))
        .unwrap_err();
        assert!(!err.contains("synthetic") && !err.contains("fixture-key"));
        if status == 302 {
            assert!(err.contains("跳转"), "{err}")
        }
        assert_eq!(track.join().unwrap().len(), 1);
    }
    let (port, track) = server(vec![(200, "late".into(), 400)]);
    let err = block(run(
        &profile(Protocol::Openai, port),
        "model-x",
        Some("fixture-key"),
        &evidence(),
        Duration::from_millis(150),
    ))
    .unwrap_err();
    assert!(err.contains("超时"), "{err}");
    assert_eq!(track.join().unwrap().len(), 1);
}

#[test]
fn rejects_injection_no_evidence_and_incomplete_output() {
    let e = evidence();
    for raw in [
        r#"{"picks":[3,1]}"#,
        r#"{"picks":[1,1]}"#,
        r#"{"picks":[1,2],"command":"boom"}"#,
        r#"{"picks":[1]}"#,
        r#"{"picks":[1,"2"]}"#,
        "<img onerror=noop>",
        "{}",
    ] {
        assert!(e.decode(raw).is_err(), "{raw}");
    }
    for k in [
        "sample", "raw", "har", "url", "html", "headers", "prompt", "token", "cookie",
    ] {
        let mut ev = schema();
        ev[k] = json!("canary");
        assert!(serde_json::from_value::<Evidence>(ev).is_err());
    }
    for bad in [
        "api_key",
        "authorization",
        "cookie",
        "header",
        "password",
        "session_id",
        "https://outside.invalid",
        "<html>",
        "令牌",
    ] {
        let mut e = evidence();
        e.choices[0].name = bad.into();
        assert!(e.validate().is_err());
    }
    let mut e = evidence();
    e.choices.clear();
    assert!(
        block(run(
            &profile(Protocol::Openai, 1),
            "model-x",
            None,
            &e,
            Duration::from_secs(1)
        ))
        .unwrap_err()
        .contains("结构")
    );
    assert!(
        block(run(
            &profile(Protocol::Openai, 1),
            "model-y",
            None,
            &evidence(),
            Duration::from_secs(1)
        ))
        .unwrap_err()
        .contains("该模型")
    );
    let variants = [
        reply(Protocol::Openai, r#"{"picks":[1,2]}"#, "length"),
        json!({"choices":[{"finish_reason":"tool_calls","message":{"role":"assistant","content":"{\"picks\":[1,2]}","tool_calls":[{"id":"f","type":"function","function":{"name":"other","arguments":"{}"}}]}}]}),
        reply(Protocol::Openai, r#"{"picks":[1,2]}"#, "content_filter"),
        reply(Protocol::Openai, "try to call an endpoint", "stop"),
    ];
    for response in variants {
        let (port, track) = server(vec![ok(&response.to_string())]);
        assert!(
            block(run(
                &profile(Protocol::Openai, port),
                "model-x",
                Some("fixture-key"),
                &evidence(),
                Duration::from_secs(2)
            ))
            .is_err()
        );
        assert_eq!(track.join().unwrap().len(), 1);
    }
}

#[test]
fn magpie_style_failover_chain_switches_on_429_but_stops_on_401() {
    // 1. Primary OpenAI returns 429 -> fails over to local Ollama and succeeds
    let (port_primary, track_p) = server(vec![(429, "rate limited".into(), 0)]);
    let ollama_ok = reply(Protocol::Ollama, r#"{"picks":[2,1]}"#, "stop").to_string();
    let (port_backup, track_b) = server(vec![ok(&ollama_ok)]);

    let sel_p = Selection {
        profile_id: "cloud-primary".into(),
        model: "model-x".into(),
    };
    let sel_b = Selection {
        profile_id: "local-ollama".into(),
        model: "model-x".into(),
    };
    let chain = vec![
        (sel_p.clone(), profile(Protocol::Openai, port_primary), Some("fixture-key")),
        (sel_b.clone(), profile(Protocol::Ollama, port_backup), None),
    ];
    let out = block(run_with_failover(&chain, &evidence(), Duration::from_secs(2))).unwrap();
    assert_eq!(out.mapping.picks, [2, 1]);
    assert_eq!(out.used_profile_id, "local-ollama");
    assert!(out.fallback_triggered);
    assert_eq!(out.attempts, 2);
    assert_eq!(track_p.join().unwrap().len(), 1);
    assert_eq!(track_b.join().unwrap().len(), 1);

    // 2. Fresh primary returns 401 unauthorized -> fails closed without calling backup
    let (port_401, track_401) = server(vec![(401, "denied".into(), 0)]);
    let sel_p_401 = Selection {
        profile_id: "cloud-401-primary".into(),
        model: "model-x".into(),
    };
    let chain_401 = vec![
        (sel_p_401, profile(Protocol::Openai, port_401), Some("bad-key")),
        (sel_b, profile(Protocol::Ollama, 9), None),
    ];
    let err = block(run_with_failover(&chain_401, &evidence(), Duration::from_secs(2))).unwrap_err();
    assert!(err.contains("拒绝"));
    assert_eq!(track_401.join().unwrap().len(), 1);
}

#[test]
fn strips_reasoning_think_tags_and_trips_cooldown_circuit_breaker() {
    // 1. Reasoning model output with <think>...</think> and ```json fences decodes cleanly
    let e = evidence();
    let wrapped = "<think>\nAnalyzing structural candidates 1 and 2...\n</think>\n```json\n{\"picks\":[1,2]}\n```";
    assert_eq!(e.decode(wrapped).unwrap().picks, [1, 2]);

    // 2. Stateful cooldown circuit breaker skips tripped primary in 0ms on subsequent call
    let breaker = CircuitBreakerPool::default();
    let (port_429, track_429) = server(vec![(429, "quota".into(), 0)]);
    let ok_reply = reply(Protocol::Ollama, r#"{"picks":[2,1]}"#, "stop").to_string();
    let (port_ollama, track_ollama) = server(vec![ok(&ok_reply), ok(&ok_reply)]);

    let sel_p = Selection {
        profile_id: "tripped-cloud".into(),
        model: "model-x".into(),
    };
    let sel_b = Selection {
        profile_id: "healthy-ollama".into(),
        model: "model-x".into(),
    };
    let chain = vec![
        (sel_p, profile(Protocol::Openai, port_429), Some("fixture-key")),
        (sel_b, profile(Protocol::Ollama, port_ollama), None),
    ];

    // Call 1: hits primary (429), opens breaker for 10s, falls back to Ollama (attempts == 2)
    let r1 = block(run_with_circuit_breaker(
        &breaker,
        &chain,
        &evidence(),
        Duration::from_secs(2),
        Duration::from_secs(10),
    ))
    .unwrap();
    assert_eq!(r1.attempts, 2);
    assert!(breaker.is_open("tripped-cloud"));

    // Call 2: skips tripped primary in 0ms without touching port_429 (attempts == 1, breaker_skips == 1)
    let r2 = block(run_with_circuit_breaker(
        &breaker,
        &chain,
        &evidence(),
        Duration::from_secs(2),
        Duration::from_secs(10),
    ))
    .unwrap();
    assert_eq!(r2.attempts, 1);
    assert_eq!(r2.used_profile_id, "healthy-ollama");
    let snap = breaker.snapshot();
    assert_eq!(snap.total_requests, 2);
    assert_eq!(snap.breaker_skips, 1);

    assert_eq!(track_429.join().unwrap().len(), 1);
    assert_eq!(track_ollama.join().unwrap().len(), 2);
}
