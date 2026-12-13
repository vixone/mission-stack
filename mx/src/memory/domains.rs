use anyhow::{bail, Context, Result};
use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer};
use std::collections::HashSet;
use std::fmt;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

const BUNDLED: &[u8] = include_bytes!("domains.json");
const INSTALLED_PATH: &str = ".missions/knowledge/domains.json";
const VERSION: i64 = 1;

pub(super) struct Registry {
    entries: Vec<Entry>,
}

impl Registry {
    pub(super) fn load() -> Result<Self> {
        match crate::store::profile_dir() {
            Some(home) => Self::resolve_installed(&home.join(INSTALLED_PATH)),
            None => Self::parse(BUNDLED),
        }
    }

    fn resolve_installed(path: &Path) -> Result<Self> {
        match fs::metadata(path) {
            Ok(_) => Self::load_file(path),
            Err(err) if err.kind() == ErrorKind::NotFound => Self::parse(BUNDLED),
            Err(err) => {
                Err(err).with_context(|| format!("stat domain registry {}", path.display()))
            }
        }
    }

    fn load_file(path: &Path) -> Result<Self> {
        let data =
            fs::read(path).with_context(|| format!("read domain registry {}", path.display()))?;
        Self::parse(&data).with_context(|| format!("invalid domain registry {}", path.display()))
    }

    pub(super) fn snapshot(&self) -> Result<Vec<u8>> {
        Ok(serde_json::to_vec(
            &serde_json::json!({"version":VERSION,"domains":self.entries}),
        )?)
    }

    pub(super) fn parse(data: &[u8]) -> Result<Self> {
        let RegistryFile {
            version,
            mut domains,
        } = serde_json::from_slice(data).context("decode domain registry")?;
        if version != VERSION {
            bail!("domain registry: version {version} unsupported (want {VERSION})");
        }
        if domains.is_empty() {
            bail!("domain registry: domains must not be empty");
        }
        let mut seen = HashSet::with_capacity(domains.len());
        for (i, entry) in domains.iter().enumerate() {
            if !valid_name(&entry.prefix, true) {
                bail!(
                    "domain registry: entry {i}: invalid prefix {:?}",
                    entry.prefix
                );
            }
            if !valid_name(&entry.domain, false) {
                bail!(
                    "domain registry: entry {i}: invalid domain {:?}",
                    entry.domain
                );
            }
            if !seen.insert(entry.prefix.as_str()) {
                bail!("domain registry: duplicate prefix {:?}", entry.prefix);
            }
        }
        domains.sort_unstable_by(|a, b| {
            b.prefix
                .len()
                .cmp(&a.prefix.len())
                .then_with(|| a.prefix.cmp(&b.prefix))
        });
        Ok(Self { entries: domains })
    }

    pub(super) fn classify(&self, key: &str) -> &str {
        self.entries
            .iter()
            .find(|entry| key.starts_with(entry.prefix.as_str()))
            .map_or("general", |entry| entry.domain.as_str())
    }
}

fn valid_name(name: &str, allow_dot: bool) -> bool {
    let mut bytes = name.bytes();
    let alnum = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    bytes.next().is_some_and(alnum)
        && bytes.all(|b| alnum(b) || matches!(b, b'_' | b'-') || (allow_dot && b == b'.'))
}

#[derive(Default)]
struct RegistryFile {
    version: i64,
    domains: Vec<Entry>,
}

#[derive(Default, serde::Serialize)]
struct Entry {
    prefix: String,
    domain: String,
}

// Decode objects only, matching Go's case-insensitive field names and handling
// repeated fields in order. A null scalar leaves its value unchanged in Go.
trait RegistryObject: Default {
    fn read_fields<'de, M: MapAccess<'de>>(fields: M) -> Result<Self, M::Error>;
}

fn read_object<'de, D: Deserializer<'de>, T: RegistryObject>(
    deserializer: D,
) -> Result<T, D::Error> {
    struct ObjectVisitor<T>(std::marker::PhantomData<T>);

    impl<'de, T: RegistryObject> Visitor<'de> for ObjectVisitor<T> {
        type Value = T;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("a domain registry JSON object")
        }

        fn visit_map<M: MapAccess<'de>>(self, fields: M) -> Result<T, M::Error> {
            T::read_fields(fields)
        }
    }

    deserializer.deserialize_map(ObjectVisitor(std::marker::PhantomData))
}

fn fold_field(key: &str) -> String {
    // Go's Unicode folding also matches long s against ASCII s.
    key.to_ascii_lowercase().replace('ſ', "s")
}

impl RegistryObject for RegistryFile {
    fn read_fields<'de, M: MapAccess<'de>>(mut fields: M) -> Result<Self, M::Error> {
        let mut file = Self::default();
        while let Some(key) = fields.next_key::<String>()? {
            match fold_field(&key).as_str() {
                "version" => {
                    if let Some(version) = fields.next_value::<Option<i64>>()? {
                        file.version = version;
                    }
                }
                "domains" => {
                    file.domains = fields
                        .next_value::<Option<Vec<Entry>>>()?
                        .unwrap_or_default()
                }
                _ => return Err(de::Error::unknown_field(&key, &["version", "domains"])),
            }
        }
        Ok(file)
    }
}

impl RegistryObject for Entry {
    fn read_fields<'de, M: MapAccess<'de>>(mut fields: M) -> Result<Self, M::Error> {
        let mut entry = Self::default();
        while let Some(key) = fields.next_key::<String>()? {
            let target = match fold_field(&key).as_str() {
                "prefix" => &mut entry.prefix,
                "domain" => &mut entry.domain,
                _ => return Err(de::Error::unknown_field(&key, &["prefix", "domain"])),
            };
            if let Some(value) = fields.next_value::<Option<String>>()? {
                *target = value;
            }
        }
        Ok(entry)
    }
}

impl<'de> Deserialize<'de> for RegistryFile {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        read_object(deserializer)
    }
}

impl<'de> Deserialize<'de> for Entry {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        read_object(deserializer)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(data: &str) -> Result<Registry> {
        Registry::parse(data.as_bytes())
    }

    #[test]
    fn rejects_invalid_registries() {
        for data in [
            "",
            r#"{"domains":[{"prefix":"a-","domain":"a"}]}"#,
            r#"{"version":2,"domains":[{"prefix":"a-","domain":"a"}]}"#,
            r#"{"version":1.0,"domains":[{"prefix":"a-","domain":"a"}]}"#,
            r#"{"version":1,"domains":[]}"#,
            r#"{"version":1,"domains":null}"#,
            r#"{"version":1,"extra":true,"domains":[{"prefix":"a-","domain":"a"}]}"#,
            r#"{"version":1,"domains":[{"prefix":"a-","domain":"a","x":1}]}"#,
            r#"{"version":1,"domains":[["a-","a"]]}"#,
            r#"{"version":1,"domains":[{"prefix":"a-","domain":"a"}]} {}"#,
            r#"{"version":1,"domains":[{"prefix":"a-","domain":"a"}]} x"#,
            r#"{"version":1,"domains":[{"prefix":"","domain":"a"}]}"#,
            r#"{"version":1,"domains":[{"prefix":"a b-","domain":"a"}]}"#,
            r#"{"version":1,"domains":[{"prefix":"a-","domain":"AWS"}]}"#,
            r#"{"version":1,"domains":[{"prefix":"a-","domain":"a.b"}]}"#,
            r#"{"version":1,"domains":[{"prefix":"a-","domain":"a"},{"prefix":"a-","domain":"b"}]}"#,
            r#"{"version":1,"domains":[{"prefix":"a-"}]}"#,
            r#"{"version":1,"domains":["#,
        ] {
            assert!(parse(data).is_err(), "accepted invalid registry: {data:?}");
        }
    }

    #[test]
    fn matches_longest_prefix_case_sensitively() -> Result<()> {
        let registry = parse(
            r#"{"VERSION":1,"version":null,"DOMAINS":[
            {"Prefix":"git-","Domain":"git"},
            {"prefix":"git-hub-","domain":"github"}]}
        "#,
        )?;
        assert_eq!(registry.classify("git-hub-actions"), "github");
        assert_eq!(registry.classify("git-rebase"), "git");
        assert_eq!(registry.classify("Git-rebase"), "general");
        assert_eq!(registry.classify("git"), "general");
        Ok(())
    }

    #[test]
    fn resolves_files_without_silent_fallback() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let missing = dir.path().join("missing.json");
        let custom = dir.path().join("custom.json");
        let bad = dir.path().join("bad.json");
        fs::write(
            &custom,
            r#"{"version":1,"domains":[{"prefix":"zz-","domain":"zed"}]}"#,
        )?;
        fs::write(&bad, r#"{"version":1}"#)?;

        let bundled = Registry::resolve_installed(&missing)?;
        for (key, domain) in [
            ("eks-x", "eks"),
            ("terraform-x", "terraform"),
            ("tf-x", "terraform"),
            ("karpenter-x", "karpenter"),
            ("aurora-x", "aurora"),
            ("iam-x", "iam"),
            ("pi-x", "pi"),
            ("git-x", "git"),
            ("bd-x", "bd"),
            ("memory-x", "memory"),
            ("mq-x", "mq"),
            ("artifactory-x", "artifactory"),
            ("github-x", "github"),
            ("aws-x", "aws"),
            ("unclassified-x", "general"),
            ("eks", "general"),
        ] {
            assert_eq!(bundled.classify(key), domain, "{key}");
        }

        let installed = Registry::resolve_installed(&custom)?;
        assert_eq!(installed.classify("zz-a"), "zed");
        assert_eq!(installed.classify("eks-a"), "general");
        assert!(Registry::resolve_installed(&bad).is_err());
        assert!(Registry::resolve_installed(dir.path()).is_err());
        Ok(())
    }
}
