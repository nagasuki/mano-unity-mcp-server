use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use mano_contracts::ManoError;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

#[derive(Debug, Error)]
pub enum CatalogError {
    #[error("invalid project path: {0}")]
    InvalidPath(String),
    #[error("{0}")]
    Duplicate(String),
    #[error("project not found: {0}")]
    NotFound(String),
    #[error("project catalog I/O failed: {0}")]
    Io(String),
    #[error("project catalog is corrupt: {0}")]
    Corrupt(String),
}

impl From<CatalogError> for ManoError {
    fn from(error: CatalogError) -> Self {
        match error {
            CatalogError::InvalidPath(message) => ManoError::InvalidInput(message),
            CatalogError::Duplicate(message) => ManoError::InvalidInput(message),
            CatalogError::NotFound(message) => ManoError::InvalidInput(message),
            CatalogError::Io(message) => ManoError::OperationFailed(message),
            CatalogError::Corrupt(message) => ManoError::Protocol(message),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRecord {
    pub name: String,
    /// Canonical absolute project directory.
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unity_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unity_release: Option<String>,
    pub added_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CatalogFile {
    #[serde(default = "schema_version")]
    schema_version: u32,
    #[serde(default)]
    projects: BTreeMap<String, ProjectRecord>,
}

fn schema_version() -> u32 {
    1
}

/// Durable, user-scoped project catalog. It only performs filesystem metadata
/// operations and never opens Unicode-serialized Unity YAML.
pub struct ProjectCatalog {
    path: PathBuf,
    file: CatalogFile,
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

impl ProjectCatalog {
    pub fn default_path() -> PathBuf {
        if let Ok(explicit) = std::env::var("MANO_PROJECTS_FILE")
            && !explicit.is_empty()
        {
            return PathBuf::from(explicit);
        }
        let base = if cfg!(target_os = "windows") {
            std::env::var("LOCALAPPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(|_| home_dir().join("AppData").join("Local"))
        } else {
            home_dir().join(".local").join("share")
        };
        base.join("ManoUnityMCP").join("projects.json")
    }

    pub fn load_default() -> Result<Self, CatalogError> {
        Self::load(Self::default_path())
    }

    pub fn load(path: PathBuf) -> Result<Self, CatalogError> {
        let file = if path.exists() {
            let text = std::fs::read_to_string(&path)
                .map_err(|error| CatalogError::Io(error.to_string()))?;
            if text.trim().is_empty() {
                CatalogFile::default()
            } else {
                serde_json::from_str(&text)
                    .map_err(|error| CatalogError::Corrupt(error.to_string()))?
            }
        } else {
            CatalogFile::default()
        };
        Ok(Self { path, file })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn list(&self) -> Vec<ProjectRecord> {
        self.file.projects.values().cloned().collect()
    }

    pub fn get(&self, name: &str) -> Option<&ProjectRecord> {
        self.file
            .projects
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, record)| record)
    }

    pub fn find_by_path(&self, path: &Path) -> Option<&ProjectRecord> {
        let canonical = std::fs::canonicalize(path).ok();
        self.file.projects.values().find(|record| {
            let record_path = Path::new(&record.path);
            record_path == path
                || canonical
                    .as_ref()
                    .is_some_and(|canonical| record_path == canonical.as_path())
        })
    }

    pub fn add(&mut self, path: &Path) -> Result<ProjectRecord, CatalogError> {
        let canonical = std::fs::canonicalize(path)
            .map_err(|error| CatalogError::InvalidPath(format!("{}: {error}", path.display())))?;
        if !canonical.is_dir() {
            return Err(CatalogError::InvalidPath(format!(
                "{} is not a directory",
                canonical.display()
            )));
        }
        if !canonical.join("Assets").is_dir() || !canonical.join("ProjectSettings").is_dir() {
            return Err(CatalogError::InvalidPath(format!(
                "{} is not a Unity project (Assets/ProjectSettings missing)",
                canonical.display()
            )));
        }
        let canonical_text = canonical.to_string_lossy().into_owned();
        if let Some(existing) = self
            .file
            .projects
            .values()
            .find(|record| record.path == canonical_text)
            .cloned()
        {
            return Ok(existing);
        }
        let name = canonical
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| !name.trim().is_empty())
            .map(str::to_string)
            .ok_or_else(|| {
                CatalogError::InvalidPath(format!(
                    "{} has no usable directory name",
                    canonical.display()
                ))
            })?;
        if self.get(&name).is_some() {
            return Err(CatalogError::Duplicate(format!(
                "a project named \"{name}\" is already registered at {}. Use `project remove` first or place the project under a unique directory name.",
                self.get(&name).map(|r| r.path.as_str()).unwrap_or("")
            )));
        }
        let (version, release) = read_unity_version(&canonical);
        let now = now_rfc3339();
        let record = ProjectRecord {
            name: name.clone(),
            path: canonical_text,
            unity_version: version,
            unity_release: release,
            added_at: now.clone(),
            updated_at: now,
        };
        self.file.projects.insert(name, record.clone());
        self.save()?;
        Ok(record)
    }

    pub fn remove(&mut self, name: &str) -> Result<ProjectRecord, CatalogError> {
        let key = self
            .file
            .projects
            .keys()
            .find(|key| key.eq_ignore_ascii_case(name))
            .cloned()
            .ok_or_else(|| CatalogError::NotFound(name.to_string()))?;
        let record = self.file.projects.remove(&key).expect("key exists");
        self.save()?;
        Ok(record)
    }

    /// Re-read version metadata from disk. A missing path is an error, not a
    /// silent removal; the user decides whether to remove the record.
    pub fn refresh(&mut self, name: &str) -> Result<ProjectRecord, CatalogError> {
        let key = self
            .file
            .projects
            .keys()
            .find(|key| key.eq_ignore_ascii_case(name))
            .cloned()
            .ok_or_else(|| CatalogError::NotFound(name.to_string()))?;
        let record = self
            .file
            .projects
            .get(&key)
            .cloned()
            .ok_or_else(|| CatalogError::NotFound(name.to_string()))?;
        let canonical = std::fs::canonicalize(&record.path)
            .map_err(|error| CatalogError::InvalidPath(format!("{}: {error}", record.path)))?;
        let (version, release) = read_unity_version(&canonical);
        let updated = ProjectRecord {
            unity_version: version,
            unity_release: release,
            updated_at: now_rfc3339(),
            ..record
        };
        self.file.projects.insert(key, updated.clone());
        self.save()?;
        Ok(updated)
    }

    fn save(&self) -> Result<(), CatalogError> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent).map_err(|error| CatalogError::Io(error.to_string()))?;
        }
        let text = serde_json::to_string_pretty(&self.file)
            .map_err(|error| CatalogError::Corrupt(error.to_string()))?;
        let sequence = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let temp = self
            .path
            .with_extension(format!("json.tmp-{}-{sequence}", std::process::id()));
        std::fs::write(&temp, text).map_err(|error| CatalogError::Io(error.to_string()))?;
        if self.path.exists() {
            // Windows rename does not replace an existing target.
            let _ = std::fs::remove_file(&self.path);
        }
        std::fs::rename(&temp, &self.path).map_err(|error| {
            let _ = std::fs::remove_file(&temp);
            CatalogError::Io(error.to_string())
        })
    }
}

fn home_dir() -> PathBuf {
    std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."))
}

fn now_rfc3339() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string())
}

/// Read only `ProjectVersion.txt` metadata (m_EditorVersion / m_EditorVersionWithRevision).
/// This is metadata, not scene/prefab serialization.
pub fn read_unity_version(project_root: &Path) -> (Option<String>, Option<String>) {
    let text = std::fs::read_to_string(
        project_root
            .join("ProjectSettings")
            .join("ProjectVersion.txt"),
    );
    let Ok(text) = text else {
        return (None, None);
    };
    let mut version = None;
    let mut revision = None;
    for line in text.lines() {
        if let Some(value) = line.strip_prefix("m_EditorVersion:") {
            version = Some(value.trim().to_string());
        } else if let Some(value) = line.strip_prefix("m_EditorVersionWithRevision:") {
            revision = Some(value.trim().to_string());
        }
    }
    (version, revision)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_project(name: &str) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("mano-catalog-test-{}-{}", std::process::id(), name));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("Assets")).unwrap();
        std::fs::create_dir_all(root.join("ProjectSettings")).unwrap();
        std::fs::write(
            root.join("ProjectSettings").join("ProjectVersion.txt"),
            "m_EditorVersion: 6000.6.0f1\nm_EditorVersionWithRevision: 6000.6.0f1 (abc)\n",
        )
        .unwrap();
        root
    }

    #[test]
    fn catalog_round_trip_and_metadata() {
        let project = temp_project("roundtrip");
        let file = project.join("catalog.json");
        let mut catalog = ProjectCatalog::load(file.clone()).unwrap();
        let record = catalog.add(&project).unwrap();
        assert_eq!(
            record.name,
            project.file_name().unwrap().to_string_lossy().to_string()
        );
        assert_eq!(record.unity_version.as_deref(), Some("6000.6.0f1"));
        assert!(record.unity_release.as_deref().unwrap().contains("abc"));

        let mut reloaded = ProjectCatalog::load(file).unwrap();
        assert_eq!(reloaded.list().len(), 1);
        assert!(reloaded.get(record.name.to_uppercase().as_str()).is_some());
        assert_eq!(reloaded.add(&project).unwrap().path, record.path);
        let removed = reloaded.remove(&record.name).unwrap();
        assert_eq!(removed.name, record.name);
        assert!(reloaded.list().is_empty());
        let _ = std::fs::remove_dir_all(&project);
    }

    #[test]
    fn rejects_non_unity_directory() {
        let root = std::env::temp_dir().join(format!("mano-catalog-empty-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let mut catalog = ProjectCatalog::load(root.join("catalog.json")).unwrap();
        let error = catalog.add(&root).unwrap_err();
        assert!(error.to_string().contains("not a Unity project"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn duplicate_name_at_different_path_is_refused() {
        let pid = std::process::id();
        let parent_one = std::env::temp_dir().join(format!("mano-catalog-dup1-{pid}"));
        let parent_two = std::env::temp_dir().join(format!("mano-catalog-dup2-{pid}"));
        let _ = std::fs::remove_dir_all(&parent_one);
        let _ = std::fs::remove_dir_all(&parent_two);
        let one = parent_one.join("SameProject");
        let two = parent_two.join("SameProject");
        for project in [&one, &two] {
            std::fs::create_dir_all(project.join("Assets")).unwrap();
            std::fs::create_dir_all(project.join("ProjectSettings")).unwrap();
        }
        let mut catalog = ProjectCatalog::load(parent_one.join("catalog.json")).unwrap();
        catalog.add(&one).unwrap();
        let error = catalog.add(&two).unwrap_err();
        assert!(matches!(error, CatalogError::Duplicate(_)));
        let _ = std::fs::remove_dir_all(&parent_one);
        let _ = std::fs::remove_dir_all(&parent_two);
    }
}
