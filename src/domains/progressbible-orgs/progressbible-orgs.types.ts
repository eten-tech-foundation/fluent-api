/** A row of `progressbible_orgs`: Fluent's copy of one ProgressBible organization. */
export interface StoredProgressBibleOrg {
  pbOrgId: number;
  name: string;
  removedAt: Date | null;
}

/** What one sync changed, for logs and the manual sync script. */
export interface ProgressBibleOrgSyncSummary {
  /** Organizations in ProgressBible's list this run (after dropping invalid and duplicate rows). */
  received: number;
  /** New to Fluent. */
  added: number;
  /** Already known, with a different name this run. */
  renamed: number;
  /** Had been marked removed and are back in the list. */
  restored: number;
  /** Newly missing from the list; marked removed, not deleted. */
  removed: number;
  /** Rows ProgressBible sent that failed validation or repeated an ID; each was logged. */
  skipped: number;
}
