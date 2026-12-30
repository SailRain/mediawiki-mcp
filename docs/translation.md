# Page translation

These tools work with the MediaWiki Translate extension. For an overview of source markup and the roles of translation administrators and translators, see [Page translation example](https://www.mediawiki.org/wiki/Help:Extension:Translate/Page_translation_example).

## Check availability

The server looks for the translation namespace and the relevant API modules. The source page, translation units and generated language pages have different roles.

| Task | Required capabilities |
| --- | --- |
| List units with `get_translations` | Read access and the `messagecollection` query module. Language statistics are optional. |
| Mark revisions | A writable profile, `edit`, `pagetranslation` and the `markfortranslation` module. The source must be in an allowed editing namespace. |
| Edit a unit | A writable profile with permission to edit translation units. Include the translation namespace if restricting editing to specific namespaces. |
| Tag a mark | When a profile sets `tag`, marking also requires the `tag` module and the `changetags` and `applychangetags` rights. Use an active, manually applicable site tag. |

Site permissions, page protection and extension settings still apply. Before writing, check site rules and confirm what the user wants to publish.

## Mark a source page

1. Read the complete source. Add or update `<translate>…</translate>` blocks through the ordinary reviewed edit workflow. Preserve existing unit IDs and translation variables. Let the extension create new IDs. Confirm the saved source revision before continuing.
2. Call `prepare_translation_mark` with the source `title` and current `baseRevisionId`. Review the first-mark source or the diff from the previous marked revision, rendered HTML, parse warnings, removed units and attribution policy. Omit `translateTitle` and `transclusion` to keep extension defaults. Supply explicit booleans only when intended.
3. Changes normally invalidate affected translations. Only use `noFuzzyUnits` for clearly approved exceptions. It accepts distinct numeric IDs as strings found in both source revisions. Suppressing invalidation affects **all languages**.
4. After review and authorization, call `mark_for_translation` with the exact `reviewId`, `reviewed: true` and `acknowledgeAttributionLimit: true`. A review is bound to the wiki and account, expires after ten minutes and can be used once. Preparing the same page again supersedes its previous review.
5. Check the receipt and the rendered source. Translate can add a new source revision when it inserts unit IDs. Translation pages and statistics can update asynchronously.

The marking tool excludes redirects, generated language pages identified by common language suffixes, translation units and certain system or code pages. A normal subpage whose name looks like a language code may need manual review on the wiki.

## Attribution and recovery

Marking has no general reason field. The summary suffix alone cannot label this action. When a profile sets a change tag, the server checks the new mark log entry and then applies the tag in a separate request. It can also tag a new source revision created by the mark after checking its parent, author and timestamp. It leaves a preexisting source revision untouched. If no tag is set, the receipt reports this explicitly.

Check both `verified` for the mark and `attribution.verified` when a tag is configured. After a timeout or verification failure, inspect the page history and translation log. Never repeat a mark to repair an attribution gap. If required, use the wiki's tag management controls on the verified event and revision.

## Translate a unit

Call `get_translations` with a source title and a target language. For example, use `{"title":"Manual","language":"de","limit":20}`. Follow `nextCursor` with the same site, title and language until it is null. Restart pagination if the source revision changes. A missing statistics row can mean the statistics are still updating.

Use the exact unit title returned by the server. Read its latest raw source, or verify the unit is missing before using a base revision of zero. Prepare and review the unit edit with `kind` set to `translation`. After an authorized commit, check the unit, the translated page and its language links. The extension builds the language page automatically. Avoid editing that generated page directly.
