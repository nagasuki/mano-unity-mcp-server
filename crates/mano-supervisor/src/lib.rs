//! Supervisor-side foundations: project catalog, canonical project identity and
//! later worker lifecycle/IPC. Phase 1 implements the durable catalog; worker
//! lifecycle is added in Phase 4 rather than stubbed with fake success values.

pub mod catalog;

pub use catalog::{CatalogError, ProjectCatalog, ProjectRecord};
