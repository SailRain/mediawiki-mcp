# File transfers and XML imports

Transfers are opt-in for each wiki. Set `uploadDir` in that site's local configuration to the absolute path of a dedicated staging directory. Leave it unset to disable transfers. Keep only files approved for that wiki in the directory. Do not use a home folder, a checkout, a shared folder or a place where another process can swap files.

| Operation | Local mode | Required site capability |
| --- | --- | --- |
| Upload | `edit` or `admin` | Upload API, `upload` and permission to create the target |
| Replace | `edit` or `admin` | Upload API, `upload` and either `reupload` or `reupload-own` for your own file |
| Import | `admin` | Import API and `importupload` |

A configured `editNamespaces` list must include namespace 6 for file operations or 0 for imports. Site policies, rights and size limits can further restrict transfers.

## New file

1. Inspect the file, embedded metadata and licensing. Use a regular file under `uploadDir`, without hidden components, symlinks or additional hard links. Supply its absolute path.
2. Call `prepare_upload` with the target site and inputs like these, replacing the example path with a real staged file.

   ```json
   {
     "site": "atlas",
     "operation": "upload",
     "filename": "World map.svg",
     "baseRevisionId": 0,
     "localPath": "/srv/wiki-staging/world.svg",
     "description": "Original map by the Atlas team. Released under CC0.",
     "summary": "Add the world map"
   }
   ```

3. Inspect the canonical title, SHA-256, size, preview, diff and summary. The preview sends the description to the destination wiki. The file bytes stay local until submission.
4. With authorization for this exact publication, call `commit_upload` with the same `site`, the returned `reviewId` and `reviewed: true`. The tool checks the file digest, account, current target and log again. It verifies the upload against the server's file hash and checks the resulting page and log. Inspect the rendered file page as well.

Supported inputs up to 5 MiB include JPEG, PNG, GIF, WebP, PDF and a restricted subset of static SVG. The extension must match the target file. Signature and markup checks are preliminary checks only. Inspect the actual file and use your usual malware scanning process.

## Replacement

Set `operation` to `replace`, use the current file description page's revision ID and omit `description`. Replacements preserve the description. Only existing, locally hosted files qualify. Check the existing image, its timestamp and SHA-1 before proceeding.

At commit, add `confirmReplacement: true`. If the server stashes the upload with exactly one same-name warning for the approved target, the tool checks the state again before confirming that file. Other warnings stop the operation.

## Single-revision import

Use `prepare_import` with `site`, `localPath`, the exact canonical `title`, a short lowercase `interwikiPrefix` for the source wiki, and a `summary`. Confirm the author's identity, source license, timestamp, comment and Wikitext. The preview sends the Wikitext to the destination. Authorize the operation separately, then pass `site`, `reviewId` and `reviewed: true` to `commit_import`.

The XML input must be UTF-8, with one new main-space page and a single named-author revision using the Wikitext model, `text/x-wiki` format and a UTC timestamp. The importer reconstructs an export from reviewed fields. It omits site settings and original numeric IDs. Both the input and the rebuilt XML are limited to 1 MiB. This workflow excludes deleted fields, multiple slots, uploaded files and log entries. Use the site's normal dump import workflow for large migrations.

## Recovery

Reviews expire in ten minutes and can be used once in the same session. MediaWiki does not offer atomic target revision checks for these transfers. Avoid concurrent updates. If a result is uncertain or verification fails, inspect the destination, history and logs before taking further action. A completed publication can still fail post-save verification, for example if the server rewrites Wikitext or omits the configured tag.
