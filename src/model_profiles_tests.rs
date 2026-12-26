use super::*;
use serde_json::json;
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    fs,
};
#[derive(Default)]
struct Memory {
    keys: RefCell<HashMap<String, String>>,
    reads: Cell<u32>,
    fail: Cell<bool>,
}
impl Vault for &Memory {
    fn add(&self, id: &str, key: &str) -> Result<()> {
        if self.fail.get() {
            return Err(VAULT.into());
        }
        self.keys.borrow_mut().insert(id.into(), key.into());
        Ok(())
    }
    fn read(&self, id: &str) -> Result<Secret> {
        self.reads.set(self.reads.get() + 1);
        self.keys
            .borrow()
            .get(id)
            .cloned()
            .map(Secret)
            .ok_or_else(|| "missing synthetic key".into())
    }
    fn remove(&self, id: &str) -> Result<()> {
        if self.fail.get() {
            return Err(VAULT.into());
        }
        self.keys.borrow_mut().remove(id);
        Ok(())
    }
}
fn change(revision: &str, protocol: &str, endpoint: &str, key: Option<&str>) -> Change {
    serde_json::from_value(
        json!({"revision":revision,"profileId":null,"label":"测试连接",
        "protocol":protocol,"endpoint":endpoint,"models":["fixture/one","fixture/two"],"key":key}),
    )
    .unwrap()
}
const EXAMPLE: &str = "https://example.invalid/api/v1/";
const KEY: &str = "synthetic-credential";
#[test]
fn multiple_connections_default_and_vault_are_independent() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Memory::default();
    let s = Store::new(dir.path(), &vault);
    let first = s.save(change("", "anthropic", EXAMPLE, Some(KEY))).unwrap();
    let own = first.profiles[0].connection.id.clone();
    let second = s
        .save(change(
            &first.revision,
            "openai",
            "https://next.invalid/v1",
            Some("second-synthetic-key"),
        ))
        .unwrap();
    assert_eq!(second.profiles.len(), 2);
    assert_eq!(vault.keys.borrow().len(), 2);
    let restored = Store::new(dir.path(), &vault).list().unwrap();
    assert_eq!(restored.revision, second.revision);
    assert_eq!(
        restored.profiles[1].connection.endpoint,
        "https://next.invalid/v1/"
    );
    let t = Selection {
        profile_id: own.clone(),
        model: "fixture/two".into(),
    };
    let selected = s.prefer(&second.revision, Some(t.clone())).unwrap();
    assert_eq!(selected.preferred, Some(t.clone()));
    let reviewed = s.plan(&selected.revision, &t).unwrap();
    assert_eq!(reviewed.protocol, Protocol::Anthropic);
    assert_eq!(vault.reads.get(), 0);
    let stored = fs::read_to_string(dir.path().join(REGISTRY)).unwrap();
    let view = serde_json::to_string(&selected).unwrap();
    for k in [KEY, "second-synthetic-key"] {
        assert!(!stored.contains(k) && !view.contains(k))
    }
    assert!(!view.contains("key_slot"));
    assert!(s.authorized_key(&second.revision, &t, &reviewed).is_err());
    assert_eq!(vault.reads.get(), 0);
    assert_eq!(
        s.authorized_key(&selected.revision, &t, &reviewed)
            .unwrap()
            .unwrap()
            .expose(),
        KEY
    );
    let removed = s.remove(&selected.revision, &own).unwrap();
    assert_eq!(removed.profiles.len(), 1);
    assert!(removed.preferred.is_none());
    assert_eq!(vault.keys.borrow().len(), 1);
    assert!(s.plan(&removed.revision, &t).is_err());
}
#[test]
fn backend_rejects_cross_service_key_reuse_and_failed_secure_storage() {
    let dir = tempfile::tempdir().unwrap();
    let v = Memory::default();
    let s = Store::new(dir.path(), &v);
    let one = s.save(change("", "openai", EXAMPLE, Some(KEY))).unwrap();
    let id = one.profiles[0].connection.id.clone();
    let mut tamper = change(&one.revision, "openai", "https://evil.invalid/v1/", None);
    tamper.profile_id = Some(id.clone());
    assert!(s.save(tamper).err().unwrap().contains("新建"));
    v.fail.set(true);
    let mut rotation = change(
        &one.revision,
        "openai",
        EXAMPLE,
        Some("synthetic-replacement"),
    );
    rotation.profile_id = Some(id.clone());
    assert!(s.save(rotation).err().unwrap().contains("凭据管理器"));
    assert_eq!(s.list().unwrap().revision, one.revision);
    assert!(s.remove(&one.revision, &id).is_err());
    assert_eq!(s.list().unwrap().profiles.len(), 1);
    let mut loaded = s.registry().unwrap();
    loaded.entries[0].connection.endpoint = "https://evil.invalid/v1/".into();
    s.write(&mut loaded).unwrap();
    let target = Selection {
        profile_id: id.clone(),
        model: "fixture/one".into(),
    };
    let tampered = s.plan(&loaded.revision, &target).unwrap();
    assert!(
        s.authorized_key(&loaded.revision, &target, &tampered)
            .is_err()
    );
}
#[test]
fn refuses_unsafe_addresses_models_keys_and_stale_snapshots() {
    let dir = tempfile::tempdir().unwrap();
    let v = Memory::default();
    let s = Store::new(dir.path(), &v);
    for x in [
        "file:///C:/a",
        "http://remote.invalid/v1/",
        "https://user:pass@example.invalid/v1/",
        "https://example.invalid/v1/?key=ABC",
        "https://example.invalid/%2fapi/",
        "https://example.invalid/v1#frag",
        "https://example.invalid/v1/chat/completions",
        "https://example.invalid/v1/responses",
    ] {
        assert!(s.save(change("", "openai", x, Some(KEY))).is_err(), "{x}");
    }
    for x in [
        "https://example.invalid",
        "http://localhost:11434/",
        "http://127.0.0.1:11434/api/chat",
        "http://127.0.0.1:11434/v1/",
    ] {
        assert!(s.save(change("", "ollama", x, None)).is_err(), "{x}");
    }
    assert!(
        s.save(change(
            "",
            "anthropic",
            "http://127.0.0.1:8080/v1/",
            Some(KEY)
        ))
        .is_err()
    );
    assert!(
        s.save(change("", "gemini", "https://gemini.invalid/v1beta/", None))
            .is_err()
    );
    assert!(
        s.save(change("", "openai", EXAMPLE, Some("KEY\r\nHeader")))
            .is_err()
    );
    let mut bad = change("", "gemini", "https://gemini.invalid/v1beta/", Some(KEY));
    bad.models = vec!["anthropic::abc".into()];
    assert!(s.save(bad).is_err());
    assert!(
        s.save(change("", "openai", "http://127.0.0.1:8080/v1/", None))
            .is_err()
    );
    assert!(v.keys.borrow().is_empty());
    let mut g = change("", "gemini", "https://gemini.invalid/v1beta/", Some(KEY));
    g.models = vec!["models/gemini-flash-demo".into()];
    let started = s.save(g).unwrap();
    assert_eq!(started.profiles[0].connection.models, ["gemini-flash-demo"]);
    let local = s
        .save(change(
            &started.revision,
            "ollama",
            "http://127.0.0.1:11434",
            None,
        ))
        .unwrap();
    assert_eq!(local.profiles.len(), 2);
    assert!(s.save(change("", "openai", EXAMPLE, Some(KEY))).is_err());
}
#[test]
fn rotation_replaces_scoped_key_and_keeps_address_immutable() {
    let dir = tempfile::tempdir().unwrap();
    let v = Memory::default();
    let s = Store::new(dir.path(), &v);
    let one = s.save(change("", "openai", EXAMPLE, Some(KEY))).unwrap();
    let old_slot = s.registry().unwrap().entries[0].key_slot.clone();
    let mut rotate = change(
        &one.revision,
        "openai",
        EXAMPLE,
        Some("synthetic-replacement"),
    );
    let id = one.profiles[0].connection.id.clone();
    rotate.profile_id = Some(id.clone());
    let two = s.save(rotate).unwrap();
    assert_ne!(old_slot, s.registry().unwrap().entries[0].key_slot);
    assert_eq!(v.keys.borrow().len(), 1);
    let route = Selection {
        profile_id: id,
        model: "fixture/one".into(),
    };
    let c = s.plan(&two.revision, &route).unwrap();
    assert_eq!(
        s.authorized_key(&two.revision, &route, &c)
            .unwrap()
            .unwrap()
            .expose(),
        "synthetic-replacement"
    );
    assert_eq!(s.list().unwrap().revision, two.revision);
}

#[test]
fn ordered_fallback_chain_validates_and_cleans_up_on_remove() {
    let dir = tempfile::tempdir().unwrap();
    let v = Memory::default();
    let s = Store::new(dir.path(), &v);
    let one = s.save(change("", "openai", EXAMPLE, Some(KEY))).unwrap();
    let p1 = one.profiles[0].connection.id.clone();
    let two = s
        .save(change(
            &one.revision,
            "ollama",
            "http://127.0.0.1:11434",
            None,
        ))
        .unwrap();
    let p2 = two.profiles[1].connection.id.clone();

    let sel1 = Selection {
        profile_id: p1.clone(),
        model: "fixture/one".into(),
    };
    let sel2 = Selection {
        profile_id: p2.clone(),
        model: "fixture/two".into(),
    };
    let with_fb = s
        .set_fallbacks(&two.revision, vec![sel2.clone()])
        .unwrap();
    assert_eq!(with_fb.fallbacks, vec![sel2.clone()]);

    let chain = s.plan_with_fallbacks(&with_fb.revision, &sel1).unwrap();
    assert_eq!(chain.len(), 2);
    assert_eq!(chain[0].0, sel1);
    assert_eq!(chain[1].0, sel2);

    let after_rm = s.remove(&with_fb.revision, &p2).unwrap();
    assert!(after_rm.fallbacks.is_empty());
}
