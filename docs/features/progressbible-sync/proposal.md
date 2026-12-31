# ProgressBible Sync — Proposal

**Date:** 2026-12-12
**Status:** Draft; open questions need answers before design
**Depends on:** [integration-clients](../integration-clients/README.md) (key auth for outside systems)

## Problem

ProgressBible (PB) is a data clearinghouse where many organizations contribute
Bible-translation data: engagement metadata and chapters completed. Fluent
clients use Fluent to create projects and produce translated Scripture. Some of
those clients want to share their project metadata and chapter-completion data
with PB.

PB will **pull** that data from the Fluent API on a schedule (at least monthly,
possibly daily), using an integration key issued to PB.

This proposal checks what Fluent can already supply, lists the gaps, and asks
the questions that must be answered before the endpoint is designed.

## How responsibility divides

| Concern                                                      | Owner                                       |
| ------------------------------------------------------------ | ------------------------------------------- |
| Deciding which Fluent orgs share with PB                     | Fluent (the client org, recorded in Fluent) |
| Sending complete, correct data for those orgs                | Fluent                                      |
| Masking "Confidential" engagements for other PB contributors | PB                                          |
| Letting contributors see their own data unmasked             | PB                                          |
| Per-organization sharing exceptions inside PB                | PB                                          |
| Curated reports and PB's own API                             | PB                                          |

Fluent sends data only to PB, and only for orgs that agreed to share. Masking
happens inside PB. Fluent needs to send enough (for example, a sensitivity
level, if Fluent owns it) for PB to mask correctly.

## What Fluent already has

| Need                                   | Current support                                                                                                                                   |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| PB authenticates to pull data          | Integration-client keys (`flk_…`) with scopes, from the integration-clients feature. PB gets its own client and key.                              |
| Only consenting orgs are shared        | `integration_client_orgs`: PB's client sees data only from the Fluent orgs it has been granted. This table is the per-org "share with PB" switch. |
| Fluent org ↔ PB org mapping            | `integration_client_orgs.external_org_id` holds the PB org ID. A planned fetch of PB's authoritative org list would validate it.                  |
| Chapter progress                       | `chapter_assignments`: one row per (milestone, bible, book, chapter) with a workflow `status` ending at `complete`.                               |
| Completion dates and incremental pulls | `chapter_assignment_status_history` timestamps every status change, so a pull can ask for "changes since the last pull."                          |
| Contributing org                       | `projects.organization`, the project's single required primary org. Partner orgs are project metadata only and don't affect sharing.              |
| Target language                        | `projects.target_language` → `languages.lang_code_iso_639_3` (unique; loaded from Ethnologue).                                                    |

## Gaps

1. **No engagement link.** PB thinks in engagements; Fluent thinks in projects
   (a source → target language pair inside one org). Nothing on a project
   records its PB engagement ID, so PB would have to guess which engagement
   Fluent's chapters belong to. This is the most important gap.
   `projects.metadata` (free-form JSON) could hold it, but nothing gives it a
   structure or checks it.
2. **No sensitivity level.** Fluent has no sensitivity or confidentiality field.
   Either PB already knows each engagement's level, or Fluent has to store
   and send it.
3. **No engagement status in PB's terms.** Fluent has `projects.is_active`,
   `projects.status` (`active` / `not_assigned`) and milestone status
   (`not_started` / `in_progress` / `completed`). None of these matches PB's
   engagement-status vocabulary, so a mapping or a new field is needed.
4. **Language identification is thin.**
   - `languages.lang_code_iso_639_3` is optional, so a project whose target
     language has no ISO code can't be matched.
   - There is no language variety (dialect) level.
5. **Sharing is all-or-nothing per org.**
   - Granting an org shares every project in it. There's no way to leave one
     project out (for example, a confidential one).
   - Today grants are made with an admin script
     (`npm run db:create-integration-key`). Org admins can't agree to share,
     or withdraw, themselves.
6. **Counting rules aren't defined.**
   - **Text and audio:** the same chapter can appear in a text milestone and an
     audio milestone. Do they count separately or once?
   - **Reopened chapters:** a chapter can move back out of `complete`. Should
     PB's count go down?
   - **Stages:** should Fluent report only `complete`, or counts per stage
     (drafted, checked, consultant-approved)? Projects can rename and reorder
     their workflow stages (`project_workflow_stages`), so only the fixed
     statuses can be reported reliably.

## Open questions

For the Fluent team and PB to answer together:

1. **Engagement ID.** Who supplies the PB engagement ID for a project: the
   client when creating the project, a lookup against PB, or an admin? Can one
   Fluent project map to several engagements, or the reverse?
2. **Sensitivity.** Does PB own each engagement's sensitivity level, so Fluent
   never stores it, or should Fluent store and send it?
3. **Sharing granularity.** Is per-org sharing enough, or do clients need to
   leave out individual projects? Who records the decision: the org's admins
   in Fluent, or Fluent staff?
4. **Payload shape.** Does PB want per-chapter rows with completion dates, or
   totals per book or per engagement? Text and audio separately?
5. **Status.** What is PB's engagement-status vocabulary, and should Fluent map
   to it or let clients set it?
6. **Cadence and history.** Is a "changed since" pull wanted, or a full snapshot
   each time? Does PB need history (when each chapter was completed), or only
   current totals?
7. **Languages.** Does PB need anything beyond the ISO 639-3 code, such as a
   variety or ROLV code?

## Proposed direction (subject to the answers)

- **Endpoint.** `GET /integrations/v1/…` routes under the existing
  integration-key auth, needing the `completions:read` scope. They return only
  projects whose primary org is in the client's `allowedOrgIds`. Projects in
  other orgs return 404, as already set out in `docs/permissions.md`.
- **Engagement link.** A typed field (a column or validated metadata) on the
  project for the PB engagement ID.
- **Incremental pulls.** A `since` timestamp parameter built on
  `chapter_assignment_status_history`, with cursor pagination.
- **Org list.** A background job fetches PB's authoritative org list (at startup,
  without blocking it, then on a schedule) into a `progressbible_orgs` table.
  If a fetch fails, the last good copy is kept. The list is used to validate
  `external_org_id`.

## Out of scope

- Masking. That's PB's responsibility (see "How responsibility divides").
- Fluent pushing data to PB. PB pulls.
- Any UI. That's a separate frontend proposal, if org self-service sharing is
  wanted.
