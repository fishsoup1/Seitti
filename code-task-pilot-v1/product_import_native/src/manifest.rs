use crate::limits::Limits;
use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::{Map, Number, Value};
use std::collections::{BTreeSet, HashSet};
use std::fmt;

pub const MANIFEST_NAME: &str = "opensilk.task.json";
pub const SRC_DIR_NAME: &str = "src";
pub const MANIFEST_SCHEMA_VERSION: u64 = 1;
const MAX_ID_LENGTH: usize = 64;
const MAX_NAME_LENGTH: usize = 100;
const MAX_VERSION_LENGTH: usize = 128;
const MAX_TASK_KIND_LENGTH: usize = 64;
const MAX_OUTPUT_FORMAT_LENGTH: usize = 32;
const MAX_ARTIFACT_LABEL_LENGTH: usize = 200;
const MAX_COMPONENT_BYTES: usize = 255;

const REQUIRED_KEYS: [&str; 4] = ["schema", "id", "name", "entry"];
const ALLOWED_MANIFEST_KEYS: [&str; 8] = [
    "schema", "id", "name", "entry", "task_kind", "output", "artifacts", "version",
];
const ENTRY_KEYS: [&str; 2] = ["kind", "path"];
const OUTPUT_KEYS: [&str; 2] = ["format", "path"];
const ARTIFACT_KEYS: [&str; 2] = ["path", "label"];

const RESERVED_WINDOWS_STEMS: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];
const SECRET_FILE_EXACT: [&str; 12] = [
    ".env", ".npmrc", ".pypirc", ".netrc", ".htpasswd", "id_rsa", "id_dsa", "id_ecdsa",
    "id_ed25519", "credentials.json", "secrets.json", "secrets.yaml",
];
const SECRET_FILE_SUFFIXES: [&str; 8] = [
    ".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx", ".ppk",
];
const SECRET_DIR_NAMES: [&str; 5] = [".ssh", ".gnupg", ".aws", ".kube", ".azure"];

#[derive(Debug, Clone, Default)]
pub struct ManifestMeta {
    pub id: Option<String>,
    pub name: Option<String>,
    pub version_label: Option<String>,
    pub manifest_json: Option<String>,
    pub entry_kind: Option<String>,
    pub entry_path: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ManifestFailure {
    pub code: String,
    pub detail: String,
    pub meta: ManifestMeta,
}

#[derive(Debug, Clone)]
pub struct ValidManifest {
    pub id: String,
    pub name: String,
    pub version_label: Option<String>,
    pub manifest_json: String,
    pub entry_path: String,
}

struct NoDupValue(Value);

impl<'de> Deserialize<'de> for NoDupValue {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(NoDupVisitor)
    }
}

struct NoDupVisitor;

impl<'de> Visitor<'de> for NoDupVisitor {
    type Value = NoDupValue;

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a JSON value with unique object keys")
    }

    fn visit_bool<E: de::Error>(self, value: bool) -> Result<Self::Value, E> {
        Ok(NoDupValue(Value::Bool(value)))
    }

    fn visit_i64<E: de::Error>(self, value: i64) -> Result<Self::Value, E> {
        Ok(NoDupValue(Value::Number(Number::from(value))))
    }

    fn visit_u64<E: de::Error>(self, value: u64) -> Result<Self::Value, E> {
        Ok(NoDupValue(Value::Number(Number::from(value))))
    }

    fn visit_f64<E: de::Error>(self, value: f64) -> Result<Self::Value, E> {
        Number::from_f64(value)
            .map(|number| NoDupValue(Value::Number(number)))
            .ok_or_else(|| E::custom("non-finite JSON number"))
    }

    fn visit_str<E: de::Error>(self, value: &str) -> Result<Self::Value, E> {
        Ok(NoDupValue(Value::String(value.to_owned())))
    }

    fn visit_string<E: de::Error>(self, value: String) -> Result<Self::Value, E> {
        Ok(NoDupValue(Value::String(value)))
    }

    fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
        Ok(NoDupValue(Value::Null))
    }

    fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
        Ok(NoDupValue(Value::Null))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut sequence: A) -> Result<Self::Value, A::Error> {
        let mut values = Vec::new();
        while let Some(NoDupValue(value)) = sequence.next_element::<NoDupValue>()? {
            values.push(value);
        }
        Ok(NoDupValue(Value::Array(values)))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut access: A) -> Result<Self::Value, A::Error> {
        let mut map = Map::new();
        while let Some(key) = access.next_key::<String>()? {
            if map.contains_key(&key) {
                return Err(de::Error::custom(format!("__duplicate_key__:{key}")));
            }
            let NoDupValue(value) = access.next_value::<NoDupValue>()?;
            map.insert(key, value);
        }
        Ok(NoDupValue(Value::Object(map)))
    }
}

fn fail(meta: &ManifestMeta, code: &str, detail: impl Into<String>) -> ManifestFailure {
    ManifestFailure {
        code: code.to_string(),
        detail: detail.into(),
        meta: meta.clone(),
    }
}

fn unsupported(meta: &ManifestMeta, detail: impl Into<String>) -> ManifestFailure {
    ManifestFailure {
        code: "Unsupported".to_string(),
        detail: detail.into(),
        meta: meta.clone(),
    }
}

pub fn parse_and_validate(bytes: &[u8], limits: &Limits) -> Result<ValidManifest, ManifestFailure> {
    let mut meta = ManifestMeta::default();
    let text = match std::str::from_utf8(bytes) {
        Ok(text) => text,
        Err(error) => return Err(fail(&meta, "manifest_invalid_encoding", error.to_string())),
    };
    let mut deserializer = serde_json::Deserializer::from_str(text);
    let parsed = match NoDupValue::deserialize(&mut deserializer) {
        Ok(value) => value,
        Err(error) => {
            let message = error.to_string();
            if message.contains("__duplicate_key__:") {
                return Err(fail(&meta, "manifest_duplicate_key", message));
            }
            return Err(fail(&meta, "manifest_invalid_json", message));
        }
    };
    if let Err(error) = deserializer.end() {
        return Err(fail(&meta, "manifest_invalid_json", error.to_string()));
    }
    let manifest = match parsed.0 {
        Value::Object(map) => map,
        _ => return Err(fail(&meta, "manifest_not_object", "manifest JSON root must be an object")),
    };

    let keys: BTreeSet<&str> = manifest.keys().map(String::as_str).collect();
    let missing: Vec<&str> = REQUIRED_KEYS
        .iter()
        .copied()
        .filter(|key| !keys.contains(key))
        .collect();
    if !missing.is_empty() {
        return Err(fail(
            &meta,
            "manifest_missing_field",
            "missing_required_field",
        ));
    }

    let schema = manifest.get("schema");
    let schema_ok = matches!(schema, Some(Value::Number(number)) if number.as_u64() == Some(MANIFEST_SCHEMA_VERSION));
    if !schema_ok {
        return Err(fail(&meta, "invalid_schema", "schema must be integer 1"));
    }

    let task_id = match manifest.get("id") {
        Some(Value::String(value)) => validate_task_id(value)?,
        _ => return Err(fail(&meta, "invalid_id", "id must be a string")),
    };
    let display_name = match manifest.get("name") {
        Some(Value::String(value)) => validate_text(value, "invalid_name", "name", MAX_NAME_LENGTH)?,
        _ => return Err(fail(&meta, "invalid_name", "name must be a string")),
    };
    meta.id = Some(task_id.clone());
    meta.name = Some(display_name.clone());

    let unknown: Vec<&str> = keys
        .iter()
        .copied()
        .filter(|key| !ALLOWED_MANIFEST_KEYS.contains(key))
        .collect();
    if let Some(field) = unknown.first() {
        return Err(unsupported(
            &meta,
            format!("unsupported_manifest_field:{field}"),
        ));
    }

    if let Some(value) = manifest.get("version") {
        let version = match value {
            Value::String(value) => match validate_text(value, "invalid_version", "version", MAX_VERSION_LENGTH) {
                Ok(version) => version,
                Err(failure) => return Err(fail(&meta, &failure.code, failure.detail)),
            },
            _ => return Err(fail(&meta, "invalid_version", "version must be a string")),
        };
        meta.version_label = Some(version);
    }
    if let Some(value) = manifest.get("task_kind") {
        match value {
            Value::String(value) => {
                if let Err(failure) =
                    validate_text(value, "invalid_task_kind", "task_kind", MAX_TASK_KIND_LENGTH)
                {
                    return Err(fail(&meta, &failure.code, failure.detail));
                }
            }
            _ => return Err(fail(&meta, "invalid_task_kind", "task_kind must be a string")),
        }
    }
    if let Some(output) = manifest.get("output") {
        validate_output_metadata(output, limits, &meta)?;
    }
    if let Some(artifacts) = manifest.get("artifacts") {
        validate_artifacts_metadata(artifacts, limits, &meta)?;
    }

    let entry = match manifest.get("entry") {
        Some(Value::Object(entry)) => entry,
        _ => return Err(fail(&meta, "invalid_entry", "entry must be an object with kind and path")),
    };
    let kind = match entry.get("kind") {
        Some(Value::String(value)) if !value.is_empty() => value.clone(),
        _ => return Err(fail(&meta, "invalid_entry", "entry.kind and entry.path must be non-empty strings")),
    };
    let raw_path = match entry.get("path") {
        Some(Value::String(value)) if !value.is_empty() => value.clone(),
        _ => return Err(fail(&meta, "invalid_entry", "entry.kind and entry.path must be non-empty strings")),
    };
    meta.entry_kind = Some(kind.clone());
    meta.entry_path = Some(raw_path.clone());
    meta.manifest_json = Some(canonical_json(&Value::Object(manifest.clone())));

    if kind != "script" {
        return Err(unsupported(&meta, "unsupported_entry_kind"));
    }
    let extra: Vec<&str> = entry
        .keys()
        .map(String::as_str)
        .filter(|key| !ENTRY_KEYS.contains(key))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    if let Some(field) = extra.first() {
        return Err(unsupported(
            &meta,
            format!("unsupported_entry_field:{field}"),
        ));
    }
    let entry_path = validate_entry_path(&raw_path, limits, &meta)?;
    meta.entry_path = Some(entry_path.clone());

    Ok(ValidManifest {
        id: task_id,
        name: display_name,
        version_label: meta.version_label.clone(),
        manifest_json: meta.manifest_json.clone().unwrap_or_default(),
        entry_path,
    })
}

fn canonical_json(value: &Value) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "null".to_string())
}

fn validate_task_id(value: &str) -> Result<String, ManifestFailure> {
    let meta = ManifestMeta::default();
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_ID_LENGTH {
        return Err(fail(&meta, "invalid_id", "id length must be between 1 and 64"));
    }
    if !bytes[0].is_ascii_lowercase() {
        return Err(fail(&meta, "invalid_id", "id must start with a lowercase ASCII letter"));
    }
    for byte in &bytes[1..] {
        if byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-' {
            continue;
        }
        return Err(fail(
            &meta,
            "invalid_id",
            "id may contain only lowercase letters, digits, and '-' after the first character",
        ));
    }
    Ok(value.to_string())
}

fn validate_text(
    value: &str,
    code: &str,
    label: &str,
    max_length: usize,
) -> Result<String, ManifestFailure> {
    let meta = ManifestMeta::default();
    if value.is_empty() || value.trim() != value {
        return Err(fail(&meta, code, format!("{label} must be non-empty without outer whitespace")));
    }
    if value.chars().count() > max_length {
        return Err(fail(&meta, code, format!("{label} exceeds {max_length} characters")));
    }
    if value.chars().any(|ch| (ch as u32) < 32 || (ch as u32) == 127) {
        return Err(fail(&meta, code, format!("{label} contains control characters")));
    }
    Ok(value.to_string())
}

fn validate_component(component: &str, code: &str, meta: &ManifestMeta) -> Result<(), ManifestFailure> {
    if component.is_empty() || component == "." || component == ".." {
        return Err(fail(meta, code, "invalid empty or dot path component"));
    }
    if component.len() > MAX_COMPONENT_BYTES {
        return Err(fail(meta, code, "path component is too long"));
    }
    if component.chars().any(|ch| {
        let value = ch as u32;
        value < 32 || value == 127 || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
    }) {
        return Err(fail(meta, code, "path component contains forbidden characters"));
    }
    if component.ends_with(' ') || component.ends_with('.') {
        return Err(fail(meta, code, "path component must not end with a space or dot"));
    }
    let stem = component
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    if RESERVED_WINDOWS_STEMS.contains(&stem.as_str()) {
        return Err(fail(meta, code, "path component is a reserved Windows name"));
    }
    Ok(())
}

fn validate_metadata_path(
    value: &str,
    code: &str,
    limits: &Limits,
    meta: &ManifestMeta,
) -> Result<String, ManifestFailure> {
    if value.is_empty() || value.trim() != value {
        return Err(fail(meta, code, "relative path must be a non-empty string without outer whitespace"));
    }
    if value.len() > limits.max_relpath_bytes {
        return Err(fail(meta, "limit_relpath_length", "path exceeds max_relpath_bytes"));
    }
    if value.starts_with('/') || value.contains('\\') || value.contains(':') || value.contains('\0') {
        return Err(fail(meta, code, "path must be a relative POSIX-style path without ':' or '\\\\'"));
    }
    let parts: Vec<&str> = value.split('/').collect();
    if parts.iter().any(|part| part.is_empty() || *part == "." || *part == "..") {
        return Err(fail(meta, code, "path must not contain empty, '.' or '..' segments"));
    }
    for part in &parts {
        validate_component(part, code, meta)?;
    }
    if parts.len() > limits.max_depth {
        return Err(fail(meta, "limit_depth", "path exceeds max_depth"));
    }
    Ok(value.to_string())
}

fn validate_output_metadata(
    output: &Value,
    limits: &Limits,
    meta: &ManifestMeta,
) -> Result<(), ManifestFailure> {
    let object = match output {
        Value::Object(object) => object,
        _ => return Err(fail(meta, "invalid_output", "output must be an object with format and path")),
    };
    let unknown: Vec<&str> = object
        .keys()
        .map(String::as_str)
        .filter(|key| !OUTPUT_KEYS.contains(key))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    if let Some(field) = unknown.first() {
        return Err(unsupported(meta, format!("unsupported_output_field:{field}")));
    }
    let format = match object.get("format") {
        Some(Value::String(value)) => value,
        _ => return Err(fail(meta, "invalid_output", "output requires both format and path")),
    };
    let path = match object.get("path") {
        Some(Value::String(value)) => value,
        _ => return Err(fail(meta, "invalid_output", "output requires both format and path")),
    };
    validate_text(format, "invalid_output", "output.format", MAX_OUTPUT_FORMAT_LENGTH)?;
    validate_metadata_path(path, "invalid_output", limits, meta)?;
    Ok(())
}

fn validate_artifacts_metadata(
    artifacts: &Value,
    limits: &Limits,
    meta: &ManifestMeta,
) -> Result<(), ManifestFailure> {
    let list = match artifacts {
        Value::Array(list) => list,
        _ => return Err(fail(meta, "invalid_artifacts", "artifacts must be a list")),
    };
    let mut seen: HashSet<String> = HashSet::new();
    for artifact in list {
        let object = match artifact {
            Value::Object(object) => object,
            _ => return Err(fail(meta, "invalid_artifacts", "artifact must be an object")),
        };
        let unknown: Vec<&str> = object
            .keys()
            .map(String::as_str)
            .filter(|key| !ARTIFACT_KEYS.contains(key))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        if let Some(field) = unknown.first() {
            return Err(unsupported(meta, format!("unsupported_artifact_field:{field}")));
        }
        let path = match object.get("path") {
            Some(Value::String(value)) => value,
            _ => return Err(fail(meta, "invalid_artifacts", "artifact requires both path and label")),
        };
        let label = match object.get("label") {
            Some(Value::String(value)) => value,
            _ => return Err(fail(meta, "invalid_artifacts", "artifact requires both path and label")),
        };
        let validated = validate_metadata_path(path, "invalid_artifacts", limits, meta)?;
        validate_text(label, "invalid_artifacts", "artifact.label", MAX_ARTIFACT_LABEL_LENGTH)?;
        let folded = fold_case(&validated);
        if !seen.insert(folded) {
            return Err(fail(meta, "invalid_artifacts", "artifact path duplicates another path ignoring case"));
        }
    }
    Ok(())
}

fn validate_entry_path(
    value: &str,
    limits: &Limits,
    meta: &ManifestMeta,
) -> Result<String, ManifestFailure> {
    if value.is_empty() || value.trim() != value {
        return Err(fail(meta, "invalid_entry_path", "entry.path must be a non-empty relative path string without outer whitespace"));
    }
    if value.starts_with('/') || value.contains('\\') || value.contains(':') || value.contains('\0') {
        return Err(fail(meta, "invalid_entry_path", "entry.path must be relative to src/ using '/' separators, without ':' or '\\\\'"));
    }
    let parts: Vec<&str> = value.split('/').collect();
    if parts.iter().any(|part| part.is_empty() || *part == "." || *part == "..") {
        return Err(fail(meta, "invalid_entry_path", "entry.path must not contain empty, '.' or '..' path segments"));
    }
    for part in &parts {
        validate_component(part, "invalid_entry_path", meta)?;
    }
    let filename = parts.last().copied().unwrap_or("");
    if filename.chars().count() <= 3 || !filename.ends_with(".py") {
        return Err(fail(meta, "entry_not_python_script", "entry.path must name a .py script relative to src/"));
    }
    let full = format!("src/{value}");
    if full.len() > limits.max_relpath_bytes {
        return Err(fail(meta, "limit_relpath_length", "entry path exceeds max_relpath_bytes"));
    }
    if 1 + parts.len() > limits.max_depth {
        return Err(fail(meta, "limit_depth", "entry path exceeds max_depth"));
    }
    Ok(value.to_string())
}

pub fn fold_case(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        if ch == 'ß' {
            out.push_str("ss");
        } else {
            out.extend(ch.to_lowercase());
        }
    }
    out
}

pub fn is_forbidden_secret_name(name: &str, is_dir: bool) -> bool {
    let lowered = fold_case(name);
    if lowered == ".env" || lowered.starts_with(".env.") {
        return true;
    }
    if SECRET_FILE_EXACT.contains(&lowered.as_str()) {
        return true;
    }
    if is_dir {
        return SECRET_DIR_NAMES.contains(&lowered.as_str());
    }
    SECRET_FILE_SUFFIXES.iter().any(|suffix| lowered.ends_with(suffix))
}

/// Path component validation reused by the filesystem walker.
pub fn validate_component_name(component: &str, code: &str) -> Result<(), (String, String)> {
    let meta = ManifestMeta::default();
    validate_component(component, code, &meta).map_err(|failure| (failure.code, failure.detail))
}