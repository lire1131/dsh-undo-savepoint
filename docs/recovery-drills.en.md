# Recovery drill scenarios

- Compiled for issue #58
- Scope: describes current behavior, only scenarios that can actually be exercised
- How to run: manual drills, not part of CI

## 1. Missing files and truncation

### 1.1 Oversized single file skipped

**How to inject**. Put an artifact larger than the per-file limit into a plugin directory.

**Current behavior**. The manifest records the skipped path with reason `too-large`. The snapshot list shows the missing file count, and the detail view lists paths and reasons. The per-file limit is 256KB.

**Pass criteria**. The manifest `skipped` entry carries the path and `too-large`, and the list and detail view both show the missing count.

### 1.2 Whole snapshot truncated

**How to inject**. Make plugin directories exceed 5MB in total.

**Current behavior**. The manifest sets `truncated`. The snapshot list shows the truncated chip and the detail view explains that remaining files were not captured. The boot health check emits a warn for the most recent truncated snapshot.

**Pass criteria**. Manifest `truncated` is true, and both the list chip and the health warning appear.

### 1.3 Vault missing so a redacted file cannot be restored

**How to inject**. Let a config file go through redaction storage, delete the matching vault file, then restore.

**Current behavior**. The restore writes the `***REDACTED***` placeholder back and prints a one-line note asking the user to fill in real values. The operation is not blocked.

**Pass criteria**. The live config file contains the placeholder, and the restore output carries the vault missing note for that file.

**Boundary**. A contaminated vault entry, where the placeholder was stored as the real value, takes a different path and refuses to write. That case is out of scope here.

## 2. Patch and config files

### 2.1 Patch file emptied or plugin entry removed

**How to inject**. Empty `cordis.patch.yml`, or remove the plugin entry from `dsh.profile.bundles`.

**Current behavior**. The doctor patch trace check reports the missing entry. A restore puts the mount entry back and leaves user-written config untouched.

**Pass criteria**. The doctor reports the missing entry, and after restore the entry is back while the rest of the file is byte-identical.

### 2.2 Process killed mid-write

**How to inject**. Kill the process while a restore is writing files.

**Current behavior**. Restores write a temporary file first and then rename, so a half-written target file never lands on disk.

**Pass criteria**. The target file holds either the old or the new content, never a partial write. Leftover temporary files are safe to remove.

**Boundary**. Restores keep no journal and do not roll back across files.

## 3. Dependencies and external conditions

### 3.1 Config restored but dependencies out of sync

**How to inject**. Restore an older `package.json` or patch config while `node_modules` stays out of sync.

**Current behavior**. The restore result reports the dependency state and asks for a sync. The operation is not blocked.

**Pass criteria**. The result text carries the out-of-sync notice.

## Scenarios not included

The following three have no mechanism behind them, so they cannot be exercised today.

1. Write transaction rollback. Restores use temp file plus rename, with no cross-file journal.
2. Frontend activation check. Nothing detects whether a plugin frontend actually mounted.
3. Standalone child-process load check. Nothing loads the plugin in a child process to verify it.

## How to run

All drills are manual and stay out of CI. For each scenario, build the fixture described above, run the matching tool, and check the pass criteria.
