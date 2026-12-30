# Administration and history

Use a dedicated profile with `mode` set to `admin` for maintenance and deleted content. Give the account and its credential only the rights needed for its work. Review the target site and account with `auth_status`. Site protection, extensions, and permissions determine which operations can succeed.

## Inspect first

| Tool | What to check |
| --- | --- |
| `get_page_states` | Canonical titles, current revision IDs, namespace, existence, protection. Supply up to 50 distinct titles or 500 with `apihighlimits`. |
| `list_recent_changes` | Recent edits and new pages. Filter by either title or namespace. `unpatrolledOnly` requires patrol rights. The same 50 and 500 limits apply. |
| `get_page_history` | Revision IDs, timestamps, authors, summaries and tags. Use `read_page` with a revision ID to review its source. |
| `get_page_logs` | Operations on one title. An optional `type` selects events such as moves, deletions or translation marks. |
| `get_file_history` | Versions of a local file. With `deleted` set to `true`, returns archived version metadata including IDs. |
| `get_deleted_history` | Archived revision metadata. To read a specific deleted revision, supply its exact `revisionId` and UTC `timestamp` together in `readRevision`. Suppressed and text-hidden revisions are excluded from source reads. |

Use `nextCursor` as `cursor` for the next page of results. Keep the site and filters unchanged. Most lists default to 20 records and accept up to 50. Deleted history and archived file metadata require `deletedhistory`. Reading a deleted revision's text requires `deletedtext`. The site may require additional rights.

Check your site's disclosure rules before requesting deleted content. Returned material enters the MCP client and may be sent to its model provider.

## Prepare and review a change

Use an explicit site ID and one `operation` with `prepare_maintenance`. For example, this request previews a move of a fictional page.

```json
{
  "site": "docs",
  "operation": {
    "action": "move",
    "title": "Example",
    "baseRevisionId": 42,
    "to": "Example article",
    "reason": "Use the full article name"
  }
}
```

1. Supply canonical titles and verified revision IDs. Use zero only for a missing page where the action supports it. The `editNamespaces` allowlist, if configured, applies to source and destination pages. The server excludes system pages, scripts and existing pages with a non-wikitext content model.
2. Review the returned `changes`, including the target identities, reasons, intended effects, previews and diffs where available. Check references, related pages and translations separately. Obtain the operator's authorization for the exact change.
3. Call `commit_maintenance` in the same MCP session with the same `site`, the returned `reviewId`, the exact `confirmation` string and `reviewed` set to `true`. The ticket binds the operation to the account and endpoint. It expires after ten minutes and is consumed on a commit attempt. The confirmation string identifies the reviewed plan. It cannot prove human consent.
4. Check the result, operation log, affected content, tags and related pages. Some actions create a log entry without a new revision. If the result is uncertain, inspect the site before considering another operation.

The server checks the target again before sending a write. Most administrative APIs lack an atomic revision check, so concurrent changes are still possible.

## Available operations

Supply a single-line `reason` of up to 400 UTF-8 bytes except for `patrol` and `shortenurl`. A configured `summarySuffix` is included in the reason or rollback summary. A configured tag is sent for actions other than `mergehistory` and `shortenurl`. Review the reported attribution and verify the recorded log or revision. Short links have no attribution field.

| Action | Parameters and limits |
| --- | --- |
| `move` | Supply a missing `to` title. A redirect remains unless `noRedirect` is true. File moves require `movefile` and `suppressredirect` and leave no redirect. Discussion pages and subpages stay in place. |
| `protect` | Supply `protections` with one row per restriction, including every existing direct restriction. Each row contains `type`, `level`, and `expiry`. Use level `all` to remove a restriction. Expiry accepts `infinite` or a future UTC timestamp such as `2030-05-31T00:00:00Z`. Cascading and inherited protection are excluded. |
| `patrol` | Only the latest verifiable, unpatrolled recent change is eligible. Inspect the edit before committing. |
| `rollback` | Supply the most recent editor as `user`. Inspect all consecutive revisions to be reverted. A preceding revision by another editor must appear among the latest 50 revisions. |
| `delete` | Deletes the page and its history, including local file versions for file pages. To remove only one older file version, provide the exact `oldimage` archive name from `get_file_history`. |
| `undelete` | Supply `timestamps` for selected page revisions or `fileids` for selected archived file versions. **Omitting both restores all verified versions.** The server stops when the full selection cannot be verified. |
| `revisiondelete` | Set `type` to `revision`, `archive`, `logging`, `oldimage` or `filearchive`. Supply up to 20 `ids` as strings. Use 14-digit UTC timestamps for `archive` or `oldimage`. Set disjoint `hide` and `show` lists using `content`, `comment` and `user`. Suppression is excluded. |
| `mergehistory` | Supply an existing `to` title and `destinationRevisionId`. An optional UTC `timestamp` limits the transfer. Only source revisions older than the destination's first revision are eligible. Source history must fit in 50 revisions. |
| `shortenurl` | Supply only `action` and `url`. Requires the UrlShortener extension and a local HTTPS article URL following the site's article path. Additional query parameters and credentials are rejected. |

## Batch deletion

Use `prepare_batch_delete` with a shared `reason` and a `pages` array of one to five explicit title and base revision pairs. Inspect every item. The corresponding `commit_batch_delete` accepts the same review fields as a single change.

The server checks the full batch and revalidates each item before deleting it. **A batch is not atomic.** The first uncertain result stops processing. Earlier deletions remain in effect. Inspect each affected title and log before planning any follow-up. Never automatically replay the batch.
