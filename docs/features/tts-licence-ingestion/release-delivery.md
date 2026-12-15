# TTS licensing — release delivery and operations

The licensing system and standalone reviewer are delivered in API release 1. The later releases
normalize provider-resource links and remove compatibility columns; they are not prerequisites for
classification or human review. This delivery sequence supersedes the original task documents'
phase numbers, branch instructions and two-release numbering for API #453.

## Card coverage

| Card                                                                                                          | Release 1                                                                                                              | Later releases                                                                                                  |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| [API #427](https://github.com/eten-tech-foundation/fluent-api/issues/427), DBL text-license facts             | Full-details catalog parse, text notices, idempotent provider-resource synchronization, separate recording attribution | Provider facts move behind the FK in release 2                                                                  |
| [API #428](https://github.com/eten-tech-foundation/fluent-api/issues/428), all-rights-reserved sweep          | Explicit Phase-1 compatibility command includes the English sweep                                                      | No separate deferred implementation                                                                             |
| [API #429](https://github.com/eten-tech-foundation/fluent-api/issues/429), classification pass                | Classifier, saved evidence, CLI/browser reviewer, preview/save and human-review workflow                               | No dependency on FK normalization                                                                               |
| [API #430](https://github.com/eten-tech-foundation/fluent-api/issues/430), classifications and derived status | Authoritative classification table, shared normalization and ordinary table-derived sync                               | Same behavior continues through the release-2 FK                                                                |
| [API #453](https://github.com/eten-tech-foundation/fluent-api/issues/453), provider-resource FK               | Provider-aware compatibility floor only; leave the card open                                                           | Release 2 adds/backfills FK/audio facts and switches consumers; release 3 removes bridges and deprecated schema |
| [Web #592](https://github.com/eten-tech-foundation/fluent-web/issues/592), settings notice                    | Companion Web PR, using the playback license resolver                                                                  | No dependency on API releases 2 or 3                                                                            |

The companion Platform PR adds `./fluent.sh license-reviewer`. The standalone launcher and reviewer
ship with API release 1; Platform delegates to the corresponding API checkout.
Implementation coverage does not assert production data review, QA acceptance or deployment.

## Current behavior and deliberate changes from the original tasks

- `text_license_notice` contains DBL text copyright. `recording_license_notice` retains recording
  attribution. Release 1 keeps legacy `license_notice` synchronized through a temporary database
  bridge for old binaries. The public recording-facing response contract remains stable.
- When the classification table is empty, ordinary `npm run db:sync:dbl` returns
  `reviewRequired` before writing to the catalog. Once the table has entries, an empty notice
  is forbidden, an exact normalized key uses its authoritative status, and an unmatched key
  gets cached unknown. Sync does not create classification decisions.
- The explicit classifier owns classification-table writes. An accepted unknown decision is
  authoritative and is not silently reclassified. Missing normalized keys form the new-notice backlog.
  This separation reflects the accepted clarification on API #430.
- `npm run db:sync:dbl:license-phase-one` is a separate compatibility operation. Its optimistic
  insert behavior and English reserved-rights sweep must not be mistaken for ordinary derived sync.
- Classification and paid AI requests run explicitly through the tool, outside catalog sync and TTS
  request handling. The review workflow retains decisions, evidence, reviewer provenance and receipts.
- The current CLI takes repeated samples of one configured Gemini model, with per-sample evidence.
  This is a departure from API #429's original proposal to use multiple models.
- The committed classification JSON is review input, not proof of human approval. The current reviewer
  can explicitly preview and Save valid mixed-state JSON, including unattested input, into an empty
  classification table. It preserves the supplied per-row review provenance and does not invent human
  reviewer names. Operational human approval is a separate responsibility; importing a row does not
  establish that a person reviewed it. No migration automatically imports the committed candidate.
- The original API-3 production-first sequence is changed: a production-equivalent read-only catalog
  can produce the same-PR candidate before deployment. Reconcile current production notices/membership
  before import.
- The synthesis fence remains a client-side control. Recorded playback and its attribution remain
  separate. Server-side Bible-aware enforcement is outside these cards.

## Reviewer browser checks

After the normal API install, run these commands from the API root when working on the reviewer.

```sh
npm ci --prefix tests/license-reviewer
npm run --prefix tests/license-reviewer browser:install
npm run test:license-reviewer
```

The suite runs Chromium against a disposable local reviewer with synthetic data. It checks
typing during delayed responses, navigation, simultaneous edits, retry and visible results.
The browser package has its own lockfile. Ordinary API installation, test and pre-push commands
require no browser. The License reviewer browser tests workflow runs on pull requests that
match its path filters. Use the manual workflow or local command for indirect changes such as
a root dependency upgrade, or before releasing the reviewer.

## Separate deployment checkpoints

1. **Release 1: complete licensing and compatibility floor.** Apply migrations, deploy the tool and
   provider-aware application code, verify fresh installation and populated upgrades, and retire old
   API instances before introducing operational non-DBL Bible identities. Use the explicit Phase-1
   command only for its intended compatibility procedure. Review/bootstrap classifications and verify
   ordinary sync, known/missing/empty notices, playback and settings against QA before production work.
2. **Release 2: expand and switch.** Add unique nullable `bibles.text_resource_id` and resource
   `has_audio`; backfill and install a bidirectional identity bridge. New application code uses only
   canonical resources. SuperAdmin Bible writes use `textResourceId` and reject the legacy
   `provider`, `externalId` and `hasAudio` request fields. Verify old-write/new-read and new-write/old-read behavior, tool load/save,
   review provenance, sync, worker/seed identity and watermark behavior. Release 1 is the rollback floor.
3. **Release 3: contract.** Only after release 2 is live and verified, remove both bridges, legacy
   recording alias, legacy Bible identity/audio columns, index and provider enum. Prove release-2
   application code against the contracted schema before migration. Release 2 becomes the rollback floor.

Rehearsals must preserve reviewer state and rationale, separate text and recording identities,
classification authority, stable public responses, catalogue watermarks and unrelated application data.
Do not combine these three deployment checkpoints into one migration release.

## Branches and review

Use team-owned feature branches and PRs into the current team target. Release 1 includes the latest
reviewer work. Release 2 is stacked on the reviewed release 1; release 3 is stacked on release 2.
After each predecessor merges, replay the child onto the actual merge result and rerun its checks.
Only release 1 and its Web/Platform companions are proposed for initial publication.

The task documents retain their original requirements as historical specifications. Where their
phase/order, automatic import, notice-column semantics or classification-miss behavior differ,
this delivery document describes the implementation being reviewed.
