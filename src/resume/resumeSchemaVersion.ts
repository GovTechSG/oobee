// Shared resume JSON format version; SQLite's PRAGMA user_version is separate.
export const RESUME_SCHEMA_VERSION = 1;

// SQLite starts unversioned databases at 0; tracked scans use their own schema version.
export const UNVERSIONED_SQLITE_SCHEMA_VERSION = 0;
export const RESUME_SQLITE_SCHEMA_VERSION = 1;
