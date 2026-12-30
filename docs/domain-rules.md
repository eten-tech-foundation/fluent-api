# Domain rules and review checks

These are the rules the current code and tests rely on. Each one names the code that holds it and
a test that pins it, or says that no test covers it, so a change can be checked against it. If a
change has to break a rule, say so in the PR and update this file in the same PR.

Each rule states the behavior we want. Where the code differs, the rule says so:

- **Exception:** the code differs on purpose, for the reason given.
- **Grandfathered:** the code differs and should change. Every grandfathered item is listed in
  the follow-on ticket linked from the PR that added this file.

Coding standards (the `FA-*` rules in [code-standards.md](guides/code-standards.md)) aren't
repeated here, and [permissions.md](permissions.md) stays the full reference for roles and grants.
fluent-web's [domain rules](https://github.com/eten-tech-foundation/fluent-web/blob/main/docs/domain-rules.md)
cover the browser side of the same behaviors.

Three of these look like bugs but are intentional: when two people edit the same chapter the last
save wins (see [Saving](#saving)), `POST /bibles/:bibleId/bulk-texts` needs no session, and
`POST /ai/tts/generate` takes text without saying which Bible it comes from, so the licence check
for speech runs in fluent-web (see [Scripture text and content protection](#scripture-text-and-content-protection)).

## Permissions

fluent-api decides what a user may do. fluent-web's role checks only shape its UI, as its
[Permissions](https://github.com/eten-tech-foundation/fluent-web/blob/main/docs/domain-rules.md#permissions)
rules say. [permissions.md](permissions.md) has the roles, the permission matrix and every policy;
these bullets are the invariants a change must keep.

- `authenticate` (`src/middlewares/authenticate.ts`) runs on every request except `/api/auth/*` and
  fluent-ai's `/ai-suggestions/internal/` callbacks, and never rejects a request that carries no
  credentials. A route opts in with `authenticateUser`, which answers 401 without a user and 403
  for an inactive one ([request chain](permissions.md#request-authorization-chain)). Grants are read
  from the database on every request, so a role change applies to the next one. Tests:
  `src/middlewares/authenticate.test.ts` › "should call next() silently if no session and no Bearer
  token" and "should skip authentication for /api/auth routes";
  `src/domains/self/projects/self-projects.route.test.ts` › "returns 401 when unauthenticated" and
  "returns 403 User account is inactive and does not call the service".
- `requirePermission(X)` without a scope only asks whether the user holds X somewhere. The record's
  own scope is checked after it, by the domain's `*-auth.middleware.ts` or its policy, so a new route
  that takes a record id needs both. Tests: `src/domains/users/milestones/user-milestones.route.test.ts`
  › "returns 403 when the caller lacks project:view".
- `authorize()` (`src/lib/services/permissions/authorize.ts`) scopes every grant: a global grant
  applies everywhere, an org-wide grant to its organization and every project in it, and a grant
  pinned to a project only to that project, never to an org-level action
  ([authorize()](permissions.md#the-authorize-function)). Permissions decide, never role names, so an
  Org Manager has every Project Manager power on the projects of their organization. Tests:
  `src/lib/services/permissions/authorize.test.ts` › "org-wide PM grant applies to any project in
  that org", "project-pinned grant does NOT apply to a sibling project", "project-pinned grant does
  NOT satisfy an org-scoped action (create project)" and "grants in a different org never apply".
- A user is a member of a project when they hold a role pinned to it under the project's own
  organization, or an org-wide role in that organization (`resolveIsProjectMember` in
  `src/domains/projects/users/project-users.repository.ts`). Membership lets a translator read
  their project without `project:view`. The Org Member anchor never counts, so belonging to an
  organization doesn't make someone a member of its projects
  ([Project membership](permissions.md#project-membership)). Tests:
  `src/domains/projects/project-read-access.integration.test.ts` › "returns the project to a
  translator assigned to it", "ignores a role row that names the project under another
  organization's id" and "hides a project whose only row for the user is an Org Member pinned to
  it".
- Only a global SuperAdmin may write Bibles, list, create or read organizations, delete users or
  grant SuperAdmin (`requireSuperAdmin` in `src/middlewares/role-auth.ts`). Tests:
  `src/middlewares/role-auth.test.ts` › "passes a global SuperAdmin grant holder" and "rejects an
  Org Manager holding org-scoped role:assign:org_manager (#337)";
  `src/lib/services/permissions/authorize.test.ts` › "only a global SuperAdmin can assign SuperAdmin
  role".
- `activeOrgId` only narrows lists. It never grants anything, and a user can only switch to an
  organization they hold a grant in ([activeOrgId](permissions.md#activeorgid)). Tests:
  `src/domains/users/users.active-org.route.test.ts` › "returns 403 when the user does not belong to
  the requested organization".
- Editing a chapter's content (verses, audio, editor state, presence) follows
  `ChapterAssignmentPolicy.edit`, as described under [Saving](#saving), and a manager never gets a
  translator's rights. Verse audio uploads are wider: any translator on the project may upload in
  Draft or Peer Check, and the upload rule decides the primary (see [Saving](#saving)). Submit moves
  a chapter one stage on for someone who may edit it; whoever submits an open Peer Check becomes its
  peer checker, and the drafter can never submit their own Peer Check. A translator
  (`content:update` without `content:assign`) may claim an unassigned chapter in Not started. A
  claim on a chapter someone else holds in Not started (an assigned chapter) or in Draft flags a
  claim conflict and keeps the owner; past Draft it answers 200 with the current stage and owner
  and flags nothing (S6, #552). Submit is refused with 409 (internal code
  `CHAPTER_ASSIGNMENT_HAS_CONFLICT`; the body is only `{ message }`) while any passage of the
  chapter has `conflict_status = 'conflict'` (#553), for everyone including the PM; the stage and
  its history do not change. Only ending the conflict lifts it: resolving the passage, deleting
  its recording, or deleting its last take. Reassigning and the reset to Not started
  stay allowed with a conflict open. Tests:
  `src/domains/chapter-assignments/chapter-assignments.policy.test.ts` › "does not let a
  content:assign manager use translator Peer Check rules", "allows a translator with content:update
  on an unassigned not_started chapter" and "denies a PM/org manager with content:assign";
  `src/domains/chapter-assignments/chapter-assignments.service.test.ts` › "assigns peerCheckerId to
  the submitter when Peer Check is open", "lets the first concurrent submitter win and the second
  keep the winner assignment", "flags a rival claim on an assigned chapter that is still Not
  started" and "answers 200 with the current stage and owner, without a conflict, once the chapter
  left Draft (S6)".
- Assigning a drafter or a peer checker needs `content:assign` on the project, and they have to be
  two different Project Translators of the project, while the chapter's status still allows the
  change. fluent-web's
  [Permissions](https://github.com/eten-tech-foundation/fluent-web/blob/main/docs/domain-rules.md#permissions)
  rules rely on this. **Grandfathered:** no assignment path checks the role or the status.
  `PATCH /projects/:projectId/chapter-assignments/assign-selected` checks that both are
  in the project's organization and are different people
  (`src/domains/projects/chapter-assignments/project-chapter-assignments.service.ts`), while
  `PATCH /chapter-assignments/:chapterAssignmentId` and `POST /chapter-assignments` check neither.
  Resetting assignments works only from Draft or Peer Check. Tests:
  `src/domains/projects/chapter-assignments/project-chapter-assignments.reset-selected.integration.test.ts`
  › "returns 409 for complete and leaves every row unchanged". No test covers the assignment
  checks.
- Removing someone from a project, or making them an Observer, unassigns their open work: as
  drafter in Not started and Draft, and as peer checker up to Peer Check
  (`clearUserAssignmentsAndRecordHistory` in `src/domains/projects/users/project-users.service.ts`).
  fluent-web rewrites its cached assignments the same way. Tests:
  `src/domains/projects/users/project-users.repository.integration.test.ts` › "clears chapter
  assignments when updating to Observer role".
- Roles are granted through `canAssignRole`: SuperAdmin only by a global SuperAdmin, Org Manager
  with `role:assign:org_manager` in the organization, and the three project roles with
  `role:assign:project` on that project
  ([canAssignRole](permissions.md#role-assignment-rules-canassignrole)). Nobody changes their own
  role in an organization or a project. On `POST /users` and `POST /users/invite`
  (`src/domains/users/user-auth.middleware.ts`), Org Member is only granted org-wide (403 with a
  `projectId`), and a `projectId` that isn't a project of `orgId` answers 404, both before any user
  or grant is written. On `POST /projects/:projectId/users` and
  `PATCH /projects/:projectId/users/:userId` (`src/domains/projects/users/project-users.route.ts`),
  any unknown or non-project role (including Org Member) answers 400, and a caller lacking
  `role:assign:project` on that project answers 403 via `canAssignRole`, both before any grant is
  written. Tests: `src/lib/services/permissions/authorize.test.ts` ›
  "org-scoped Org Manager can assign Org Manager in their org (#337)" and "a project-pinned assign
  grant cannot assign into a different project or different org";
  `src/domains/organizations/users/org-users.service.test.ts` › "rejects a caller changing their own
  org-level role (D2)"; `src/domains/projects/users/project-users.service.test.ts` › "returns
  FORBIDDEN if the caller tries to change their own role";
  `src/domains/users/users-invite.integration.test.ts` › "rejects a project of another
  organization and grants nothing" and "refuses an Org Member role pinned to a project and grants
  nothing"; `src/domains/projects/users/project-users.route.integration.test.ts` › "rejects %s with
  400 and persists no grant for Project Manager", "rejects a caller without role:assign:project with
  403 and persists nothing", "rejects %s with 400 and leaves existing grants unchanged for Project
  Manager" and "rejects a caller without role:assign:project with 403 and leaves existing grants
  unchanged".
- Reading, queueing and recording the use of AI suggestions needs `project:view` or
  `content:update` on the project ([AiSuggestionsPolicy](permissions.md#aisuggestionspolicy));
  queueing also needs the chapter's AI switch on (see [Async jobs](#async-jobs)). **Exception:**
  the API doesn't check the chapter's status or the caller's edit rights before queueing, since a
  suggestion never changes a verse by itself; fluent-web queues only in Draft. Tests:
  `src/domains/ai-suggestions/ai-suggestions.route.test.ts` › "requires project grants for queue,
  retrieval and exposure".
- Creating a project needs `project:create` in its organization, and the creator becomes its
  Project Manager. **Exception:** a Project Manager pinned to one project may still create projects
  in that organization, a temporary bypass described in
  [this task](tasks/2026-08-21-pm-project-create-bypass.md) (`src/domains/projects/projects.route.ts`).
  No test covers project creation's checks.
- Without a session only these answer: `GET /`, `GET /health`, the OpenAPI pages, better-auth's
  `/api/auth/*` routes, `POST /bibles/:bibleId/bulk-texts` (see
  [Scripture text and content protection](#scripture-text-and-content-protection)) and fluent-ai's
  two callbacks, which need the service key, compared in constant time
  (`src/middlewares/service-auth.ts`). Every other route needs a session, and the catalogue reads
  (`/books`, `/languages`, `/bibles`, `/pericope-sets`) need nothing more. Tests:
  `src/routes/doc.route.test.ts` › "renders the full OpenAPI spec without throwing (200, valid
  JSON)"; `src/domains/languages/languages.route.test.ts` › "returns 401 when unauthenticated". No
  test covers the service key check.

## Scripture text and content protection

- Source text lives in `bible_texts`, one row per Bible, book, chapter and verse, written only by
  ingestion and the seeds. A translation lives in `translated_verses`, one row per milestone and
  `bibleTextId`, holding plain `content` (which may be empty), optional `markers` and
  `assignedUserId`. Only three paths write verse rows: `POST /translated-verses`, turning an
  imported USFM file into verses, and moving a book to another milestone. A row with no words
  doesn't count as translated in the export, the AI look-ahead or progress. Tests:
  `src/domains/usfm/usfm.repository.integration.test.ts` › "counts only rows with words as
  translated"; `src/domains/ai-suggestions/ai-suggestions.repository.integration.test.ts` ›
  "looks ahead to a verse whose row has no words";
  `src/domains/projects/projects-usfm-milestones.integration.test.ts` › "moves an import with
  materializedAt=%s and preserves its raw file after deleting the old milestone".
- `markers` is null or an object with `headings`, `paragraphs` or both (`verseMarkersSchema` in
  `src/db/schema.ts`); `{}` is refused. Headings: 1 to 4, a `USFM_HEADING_MARKERS` marker, trimmed
  text of 1 to 300 characters with no backslash or line break (U+2028 and U+2029 included), and
  `sd` to `sd4` carry no text. Paragraphs: 1 to 20 (`MAX_VERSE_PARAGRAPHS`), offsets strictly
  increasing and inside `content`. The one repeated offset allowed is a `p` at 0 followed by
  another marker at 0, the empty `\p` before a line the verse opens (fluent-web's
  [Scripture text](https://github.com/eten-tech-foundation/fluent-web/blob/main/docs/domain-rules.md#scripture-text)
  rules depend on it). fluent-web's `HEADING_MARKERS` mirrors `USFM_HEADING_MARKERS`, so change
  both repos together. Tests: `src/db/schema.verse-markers.test.ts` › "rejects a marker that could
  smuggle USFM syntax into the export", "rejects offsets that do not strictly increase", "accepts
  an empty \p opening right before the line the verse starts" and "rejects a paragraph offset
  beyond the verse content"; `src/db/schema.verse-headings.test.ts` › "refuses heading text that
  could smuggle USFM syntax into the export", "refuses an empty heading, which would export as a
  bare marker" and "rejects newly authored text on the textless %s marker";
  `src/domains/projects/usfm-import.parse.test.ts` › "rejects %s at creation before saving an
  import". The save path has no test of its own for the 4-heading, 300-character and
  20-paragraph limits.
- On import the server decides the book from the file: the first known code in `\id`, otherwise a
  name in `\toc3` or `\mt` (`src/domains/projects/usfm-book-names.ts`). The file name never
  decides, and on the older `POST /projects` path a `bookCode` that disagrees with the file fails
  the import (`src/domains/projects/usfm-import.service.ts`). Tests:
  `src/domains/projects/usfm-import.check.test.ts` › "takes the book from \id, whatever the file is
  called (#419)" and "reads the book from \toc3 or \mt names when \id is missing";
  `src/domains/projects/projects.service.usfm-import.test.ts` › "creates the project for the books
  the files carry, not the ones the client listed".
- `POST /projects/:id/milestones/usfm-validation` writes nothing and judges each file on its own:
  no book, not valid USFM (no markers, refused by the grammar or no verses), a book already in the
  request or in `listedBookCodes`, a book the project already holds in any milestone (removed ones
  included) or a book the Source Bible lacks. `POST /projects/:id/milestones/import` runs the same
  check, creates nothing when any file is refused, and checks again inside the project lock, so a
  book added or a Source Bible changed in between answers 409
  (`src/domains/milestones/milestone-usfm-import.service.ts`). The file extension is fluent-web's
  check, not the API's. Tests: `src/domains/projects/usfm-import.check.test.ts` › "refuses a second
  file for a book already in the upload or already listed", "refuses a book the project holds,
  naming its milestone or the project" and "refuses a book the project's Source Bible does not
  have"; `src/domains/milestones/milestone-usfm-import.integration.test.ts` › "POST import creates
  nothing when a file is refused, and lists every verdict", "POST import answers 409 when the
  project gained the book after the check" and "POST import answers 409 when the Source Bible
  changed to one without the book".
- A file the grammar accepts is read as written. Only a file the grammar refuses gets one more
  try, on a copy where `\lh` and `\lf` become `\p` and an `\xt` left open in a footnote is closed.
  A parser crash gets no second try, and the stored file is never rewritten. Tests:
  `src/domains/projects/usfm-import.check.test.ts` › "reads a list the grammar accepts as written,
  so words in its header and footer stay out (fluent-web#418)", "falls back to reading list lines
  as paragraphs when the grammar refuses the list (fluent-web#418)" and "gives a parser crash no
  second try (fluent-web#418)"; `src/domains/projects/usfm-import.service.test.ts` › "materializes
  a stored fallback file without rewriting its original text".
- An imported file is kept as uploaded in `project_unit_usfm_imports`, in the same transaction
  that creates the milestone and queues the Bible text ingestion, so a queue failure rolls the
  import back. Verse rows come from it only once the Source Bible's book is fully ingested, and
  they are inserted without overwriting a row that exists, so a retry never replaces an edit.
  Verses the Source Bible lacks are skipped and logged, never invented. Footnotes, cross
  references and a heading after the last verse stay only in the stored file, and the export
  doesn't put them back. The worker retries pending imports at startup and every 60 seconds
  (`src/workers/usfm-import-recovery.ts`). Tests:
  `src/domains/milestones/milestone-usfm-import.integration.test.ts` › "POST import rolls
  everything back when ingestion cannot be queued";
  `src/domains/projects/usfm-import.service.test.ts` › "waits for confirmed book completion even
  when some source verses already exist" and "skips verses the source does not have instead of
  inventing rows"; `src/workers/usfm-import-recovery.test.ts` › "discovers imports created after
  startup and recovers a failed enqueue without restarting". No test covers the no-overwrite
  insert.
- The export (`src/domains/usfm/usfm.service.ts`, `src/lib/usfm-verse-serializer.ts`) writes each
  linked book that has source text: `\id`, `\h`, the `\toc1` to `\toc3` lines that are set and
  `\mt1`, then every source verse in order, an untranslated one as an empty `\v`. Before a verse
  come its headings and its paragraph markers at offset 0, or a default `\p` at a chapter start or
  after a heading; paragraphs inside a verse split its text at their offsets, and an offset past
  the text is dropped. Tests: `src/domains/usfm/usfm.service.test.ts` › "splits a verse across
  paragraphs at a mid-text offset", "writes an empty \p before the line a mid-chapter verse opens
  with", "ignores offsets beyond the verse content instead of corrupting the output" and "opens a
  default paragraph after a mid-chapter heading when none was stored";
  `src/lib/usfm-converter.paragraphs.test.ts` › "exports the imported paragraphs back where the
  file had them".
- Anyone who can read the project may export it (`src/domains/usfm/usfm-auth.middleware.ts`); for
  anyone else the milestone doesn't exist (404). An async export's job and download answer only
  the user who asked for it, and a download is a presigned R2 link of at most 15 minutes that never
  outlives the export's hour. Tests: `src/domains/usfm/usfm-auth.middleware.test.ts` › "lets a
  translator through only when they are a member of the project" and "denies a manager from
  another organization"; `src/lib/blob-storage.test.ts` › "caps the URL lifetime at the export
  remaining TTL near expiry". No test covers the requester check on `GET /jobs/:jobId` and
  `GET /downloads/:filename`.
- `GET /projects/:projectId/pericopes/:bookCode/:chapter` returns an empty list when the project
  has no pericope set or the set has no rows for the book, and fluent-web then shows verses one by
  one; an unknown book code is a 404. `GET /pericope-sets/:id` carries a strong ETag and answers a
  matching `If-None-Match` with 304 ([pericope-set-sync.md](guides/pericope-set-sync.md)). Tests:
  `src/domains/pericopes/pericopes.integration.test.ts` › "preserves the empty fallback for %s";
  `src/domains/pericopes/pericope-sets.integration.test.ts` › "returns an empty 304 for a matching
  %s If-None-Match" and "still returns 404 with a wildcard when the set or requested book does not
  exist".
- The API reports each Bible's `ttsLicenseStatus` from that Bible's own provider row, never from
  the recording that plays, and `unknown` when there is none. A barred Bible still serves its text
  and recordings. **Exception:** the API doesn't stop speech for a barred Bible.
  `POST /ai/tts/generate` takes only text, with no Bible or project identity (T6 in
  `src/domains/ai-tools/tts.route.ts`), so fluent-web's
  [licence fence](https://github.com/eten-tech-foundation/fluent-web/blob/main/src/features/tts/resolver/licenceFence.ts)
  is what enforces it.
  Tests: `src/domains/ai-tools/tts.route.test.ts` › "forwards the validated request to the service
  without enrichment (T6)"; `src/domains/playback-audio/playback-audio.service.test.ts` › "uses
  selected recording without borrowing its allowed text policy".
- What leaves the API: fluent-ai gets verse text and the project's id and name for the repeated
  word check, ids for AI suggestions, and text for speech. When it asks for suggestion context,
  the human translations it gets back come only from projects of the same organization
  (`src/domains/ai-suggestions/ai-suggestions.repository.ts`). BT-Servant gets the source passage,
  the prompt and the conversation with memory turned off. Aquifer, YouVersion and DBL are only
  read. Their keys never reach the browser and are sent only over HTTPS. **Grandfathered:** only
  the Aquifer and YouVersion clients refuse a base URL that isn't HTTPS. The DBL client sends its
  key to whatever `DBL_API_BASE_URL` says (`src/lib/services/dbl/dbl.client.ts`). All three follow
  redirects and `fetch` keeps the key header, so a redirect to HTTP would send the key without
  HTTPS. fluent-web reads Aquifer and YouVersion through the `/aquifer` and `/youversion`
  proxies, as its
  [Permissions](https://github.com/eten-tech-foundation/fluent-web/blob/main/docs/domain-rules.md#permissions)
  rules say. Tests:
  `src/domains/ai-tools/ai-tools.service.test.ts` › "sends fluent-ai the resolved project id (as a
  string) and name, plus the client fields";
  `src/lib/services/aquifer/aquifer.client.test.ts` › "rejects a non-HTTPS base URL before sending
  the API key" and "redacts credentials echoed back in an upstream error body";
  `src/lib/services/youversion/youversion.client.test.ts` › "rejects non-HTTPS base URL before
  sending the API key". No test covers a redirect or the organization filter on the suggestion
  context.
- Logs go to Application Insights, so they never carry verse text, prompts, keys or email
  addresses. The error handler logs only the method, path and status. Tests:
  `src/server/server.test.ts` › "keeps runtime HTTP logs free of credentials and payloads for
  status %i". **Grandfathered:** some logs still carry an email address (`src/server/server.ts`,
  `src/domains/users/users.repository.ts`, `src/middlewares/authenticate.ts`), a failed verse save
  logs the whole request, text included (`src/domains/translated-verses/translated-verses.repository.ts`),
  a failed editor state save logs its whole input, and the `checkOccurrenceRules` keys in it hold
  the repeated words (`src/domains/chapter-assignments/editor-state/user-chapter-assignment-editor-state.repository.ts`),
  USFM the grammar refuses is logged with the text of each error (`src/lib/usfm-converter.ts`), the
  DBL client logs the whole body of a failed response (`src/lib/services/dbl/dbl.client.ts`), and
  when an Aquifer or YouVersion response doesn't parse, the logged error carries up to 300
  characters of it, which can be verse text (`src/lib/services/aquifer/aquifer.client.ts`,
  `src/lib/services/youversion/youversion.client.ts`).
  A test pins the DBL one (`src/lib/services/dbl/dbl.client.test.ts` › "logs the HTTP status and
  body on a non-2xx response, so 401s and 404s stay distinguishable in logs"), and none covers the
  others.
- **Exception:** `POST /bibles/:bibleId/bulk-texts` serves source text without a session, so the
  mobile app can cache it before sign-in (decided in review on 2026-06-26). It is rate limited
  (`src/middlewares/rate-limit.ts`). Every other Bible read needs a session. Tests:
  `src/middlewares/rate-limit.test.ts` › "blocks requests over the limit with 429 and
  Retry-After". No test covers the route being open.

## Saving

- `POST /translated-verses` upserts on milestone and `bibleTextId` and replaces `content`,
  `markers` and `assignedUserId` with what the request carries
  (`src/domains/translated-verses/translated-verses.repository.ts`). A missing or null `markers`
  clears the stored structure, which is why every fluent-web save path decides which markers to
  send. `content` is stored as sent, with no trimming. No test covers the upsert itself.
- A save records the caller as the verse's `assignedUserId`. **Grandfathered:** a body that names
  another user is stored as sent (`src/domains/translated-verses/translated-verses.route.ts`). No
  test covers either.
- Who may save a verse depends on its chapter's assignment
  (`src/domains/translated-verses/translated-verse-auth.middleware.ts`, `ChapterAssignmentPolicy.edit`
  in `src/domains/chapter-assignments/chapter-assignments.policy.ts`), looked up from the verse's
  own Bible, book and chapter. Saving needs `content:update` on the project, so a Project Observer
  never saves. With it, in Draft only the drafter may save; in Peer Check the assigned peer
  checker, or any other member who isn't the drafter while none is assigned; and in the stages
  after Peer Check and before Complete any project member, which fluent-web's
  [Permissions](https://github.com/eten-tech-foundation/fluent-web/blob/main/docs/domain-rules.md#permissions)
  rules rely on. A manager (`content:assign`) may save only in those later stages, even when named
  as drafter or peer checker. In Not started and Complete nobody may save. Someone who holds
  `content:update` nowhere gets a 403 from `requirePermission` before the chapter is looked up,
  even on a project they can't read. After that check, a denied save answers 403 to someone who can
  read the project, and the same 404 as a missing record to anyone else
  ([permissions.md](permissions.md#translated-verse-and-verse-audio-writes)). So unlike
  fluent-web, the API does lock verses by status, and a verse of a neighbouring chapter is judged
  by that chapter's assignment. Tests:
  `src/domains/chapter-assignments/chapter-assignments.policy.test.ts` › "denies the drafter on
  open Peer Check", "allows a project member with content:update who is not the drafter", "keeps
  PM exclusivity when peerCheckerId is already set", "does not let a content:assign manager use
  translator Peer Check rules" and "denies edit in custom stage when stages are absent or stage is
  unlisted"; `src/domains/chapter-assignments/chapter-assignments.repository.test.ts` › "requires
  the assignment Bible to match the verse Bible";
  `src/domains/translated-verses/translated-verse-auth.middleware.test.ts` › "lets the assigned
  translator edit the verse", "returns 403 when the caller can read the project but may not edit
  the verse" (someone else's Draft) and "returns the same 404 when the caller cannot read the
  project". No test covers the lock in Not started and Complete or the 403 before the lookup.
- Verse saves carry no version, so when two people edit the same chapter the last save wins, on
  purpose, as fluent-web's Saving rules describe. `POST /chapter-assignments/:id/presence` only
  tells the client whether someone else has the chapter open; the save path never reads it
  (`src/domains/chapter-assignments/presence/`). No test covers this.
- `GET /translated-verses` returns the stored `markers`. **Grandfathered:** markers that no longer
  pass `verseMarkersSchema`, such as an old `sd` heading with text, come back as `null`
  (`src/domains/translated-verses/translated-verses.service.ts`), and a client that saves what it
  read then wipes them. No test covers the read.
- A save that crosses the AI suggestion threshold sends the backfill only after the transaction
  commits, and a failed backfill never loses the save. Tests:
  `src/domains/translated-verses/translated-verses.service.test.ts` › "sends the backfill only
  after the transaction has committed" and "keeps the draft saved when the backfill throws".
- Only verse audio carries a version token (`verse_audio_recordings.version_token`); editor state,
  `/self/settings`, book metadata and verses all keep the last write. Version-token writes follow
  `.claude/skills/versioned-resource-writers/SKILL.md`. Verse audio uploads from web (the session
  cookie) and from mobile builds sending `x-client-type: mobileV2` follow the upload rule (#552):
  any translator on the project may upload in Draft or Peer Check
  (`ChapterAssignmentPolicy.uploadAudio`), and the API picks the primary and the conflict from the
  turn (`edit`), who recorded the primary and `conflictStatus`, never from `baseVersionToken`. The
  turn is read again at the start of every attempt, not taken from the gate, so a reassignment
  while a slow upload is in flight is seen. Audio from someone without the turn is kept and the PM
  sees the conflict; once the PM resolved a passage, a late take stays an alternate and the overlap
  scan skips it, so a neighbouring passage is not flagged. Flagging a conflict without changing the
  primary keeps the token. Older mobile builds (a Bearer token without `mobileV2`; the installed
  app sends no `x-client-type` on an upload) keep the token rule and the 403 without the turn: the
  current `baseVersionToken` replaces the active take, a stale one keeps both takes and marks a
  conflict, and none at all gets last write wins. `x-client-type` is set by the client, so a Bearer
  caller that leaves out `mobileV2` chooses the older rule; every upload logs which rule ran
  (`verse_audio_upload_rule_selected`, `rule` is `turn` or `token`). An upload never ends a
  conflict. `POST /verse-audio/:projectUnitId/:bibleTextId/resolve` does, as a compare and swap,
  and in the same transaction it clears the chapter's `has_claim_conflict` and
  `claim_conflict_user_id` when that was the last passage of the chapter in conflict (#553); the
  owner and peer checker never change. `DELETE /verse-audio/:projectUnitId/:bibleTextId` of a
  recording that was in conflict does the same in its own transaction; deleting a recording that was
  not in conflict leaves the claim flags alone. Deleting the last take of a passage in conflict
  (`DELETE .../takes/:takeId`) turns the passage clean, with a compare and swap on
  `version_token`, and settles the chapter in the same transaction: without a take there is
  nothing for the PM to resolve, and the PM cannot delete the recording or upload in Draft or Peer
  Check. Deleting an alternate while another take remains changes nothing. A trigger (migration 0043) moves the chapter's `updated_at` forward, from `clock_timestamp()` and never behind the
  value it had, whenever a recording's `conflict_status` changes, is inserted as `conflict`, or a
  conflicted recording is deleted; the migration also backfills the chapters that already have a
  passage in conflict and clears the stuck claim flags of chapters whose passages were all
  resolved. `markIntersectingCoverageConflicts` locks the chapters it flags in `id` order first.
  That move makes `GET /self/chapter-assignments/all?updatedAfter=` re-send the
  chapter; each row of that list carries `hasConflict`, the same rollup as
  `GET /self/chapter-assignments`. A verse and a pericope are different types (#554): a pericope is
  anchored at its first verse, so there is one recording per project unit, verse **and**
  `granularity` (unique index `uq_verse_audio_per_bible_text_granularity`, migration 0044). Each has
  its own primary take, `version_token` and `conflict_status`; only recordings of the same type
  conflict, so a verse inside a pericope, or on its first verse, never flags it, and the loser of a
  claim still gets a conflict on their own verse. A recording keeps its type for life. `GET` and
  `DELETE /verse-audio/:projectUnitId/:bibleTextId` take an optional `?granularity=`; without it
  they act on the verse recording, or on the pericope when the verse has none. The service makes
  that choice (`findRecording`), the repository only reads the type it is given. A client that
  sends no `granularity` is never guessed: the API does not infer the type. `resolve` and the take
  delete find the recording from the take's own type, and if the take cannot be read (a database
  error) the request fails instead of falling back to the verse; a 409 then leaves
  `currentVersionToken` out rather than send the other recording's token. The chapter list orders
  by verse and then by type, verse first, so a verse and a pericope on one verse are two items with
  the same `bibleTextId`. The same rule applies to the older token rule.

  Migration 0044 swaps the unique index and splits the old rows that held both types. After the
  split it puts both sides of every overlap of the same type in conflict when one of them came out
  of the split (the old scan only saw the primary take, so a pericope hidden as an alternate never
  flagged its neighbour), never reopening a `resolved` recording, and it clears a single-take
  `conflict` only when a recording of the other type overlaps it and none of its own type does.
  It must ship in the same release as the upload rule (#552) and the chapter conflict rollup
  (#553): after #552 a single-take `conflict` can be a legitimate "not your turn", and one case
  stays ambiguous, the verse of someone who lost their turn inside a pericope, which the migration
  clears. The header of the migration holds the check to run after the deploy and a repair left as
  text.

  Deploy window: `.github/workflows/deploy.yml` runs `db:migrate` before the new app is live, and
  the old app keeps serving for about 2.5 minutes. In that window the old code still inserts with
  `ON CONFLICT (project_unit_id, bible_text_id)`, the index the migration drops, so the first
  upload of a verse with no recording yet can fail, and it reads a recording by project unit and
  verse with no type, so it can attach a take to the recording of the other type. The deploy order
  is not changed. After the deploy, take rows whose `granularity` differs from their recording's
  (query in the migration header) must be zero.

  Published app: the installed mobile app calls `GET /verse-audio/:projectUnitId/:bibleTextId`
  with no `granularity`. When a verse and a pericope share a verse it gets the verse, so the
  reconcile after a pericope upload may not find the take by its hash, and a reader of the chapter
  list that takes the first item for a `bibleTextId` gets the verse (it comes first). The API keeps
  that fallback as it is. The app needs fluent-mobile#1094 to send `granularity`, and the API
  release that accepts pericope uploads must not go out before that app change.
  Tests:
  `src/domains/verse-audio/verse-audio.granularity.integration.test.ts` › "keeps both as primary
  when the verse is the first verse of the pericope, verse first", "lists the verse before the
  pericope that starts on it, whichever was recorded first" and "flags the loser's verse and
  leaves the winner's pericope clean (S4, two claims)";
  `src/domains/verse-audio/verse-audio.granularity-migration.integration.test.ts` › "splits a row
  that holds both types into a verse recording and a pericope recording", "puts two overlapping
  pericopes that both came out of the split in conflict", "flags both sides when a split-off
  pericope overlaps a clean pericope of its own row", "never reopens a resolved recording,
  whichever side it is on", "keeps a single-take conflict when no recording of the other type
  overlaps it" and "moves the chapters forward through the 0043 trigger when it changes a
  conflict";
  `src/domains/verse-audio/verse-audio.take-lookup.service.test.ts` › "returns the error, and no
  token, when the take cannot be read" and "returns the take read error, not a not-found";
  `src/domains/verse-audio/verse-audio.granularity.route.test.ts` › "leaves currentVersionToken
  out when the token cannot be read";
  `src/domains/chapter-assignments/conflict/chapter-assignments-conflict.integration.test.ts` ›
  "clears both flags and moves updatedAt when the last conflicted passage is resolved", "keeps the
  flags while another passage of the chapter is still in conflict", "refuses the PM in Community Review, where the PM can submit",
  "advances after the PM resolves the last conflict" and "clears both flags and moves updatedAt when
  the last conflicted passage is deleted";
  `src/domains/chapter-assignments/conflict/chapter-assignments-conflict.delete-take.integration.test.ts`
  › "settles a loser who deleted the only take of a passage that has no primary (S3)", "settles the
  chapter when the last primary take is deleted" and "keeps the conflict and the lock when an
  alternate is deleted and another take remains";
  `src/domains/chapter-assignments/conflict/chapter-assignments-conflict.migration.integration.test.ts`
  › "clears the claim flags of a chapter whose passages were all resolved" and "never writes a time
  behind the one the chapter already has"; `src/domains/verse-audio/verse-audio.upload-turn.integration.test.ts` › "keeps the
  winner's take and stores the loser's as an alternate, with a conflict (S2)", "lets the first
  reviewer replace the drafter's take and flags the second", "keeps the new owner's primary when
  the chapter moves after the gate" and "does not flag a neighbouring passage when an alternate
  lands in a resolved one"; `src/domains/verse-audio/verse-audio-auth.middleware.test.ts` ›
  "keeps the 403 for the claim loser on the installed app, which sends only the Bearer token";
  `src/domains/verse-audio/verse-audio.concurrency.service.test.ts` › "marks conflict when
  baseVersionToken is stale" and "does not let a losing client clear its own conflict by retrying
  the same bytes"; `src/domains/verse-audio/verse-audio.upload.service.test.ts` › "replaces cleanly
  when baseVersionToken is omitted (legacy clients)" and "logs which upload rule ran";
  `src/domains/verse-audio/verse-audio.service.test.ts` › "rejects resolve when the unit is clean
  (never conflicted)".

- A take is deleted by its uploader or someone with `content:assign`; other readers get 403
  ([permissions.md](permissions.md#verse-audio-take-delete)). Deleting the active take promotes the
  newest one left. Tests: `src/domains/verse-audio/verse-audio.delete-take.service.test.ts` ›
  "returns FORBIDDEN for a non-owner without content:assign";
  `src/domains/verse-audio/verse-audio.delete-take.integration.test.ts` › "promotes the newest
  remaining take when the active take is deleted".
- `PUT /chapter-assignments/:id/editor-state` replaces the whole saved state of one user in one
  chapter, with no version (`src/domains/chapter-assignments/editor-state/`). Two tabs of the same
  user overwrite each other. No test covers the replace.
- `PUT /self/settings` merges by top-level key in one SQL upsert: a key that isn't sent stays, a
  key that is sent replaces its whole value, and `displayMode: null` removes that key
  (`src/domains/self/settings/`). fluent-web's rules still call this a full replace. Tests:
  `src/domains/self/settings/self-settings.route.test.ts` › "merges displayMode without erasing
  suppressions (legacy web-style write preserves displayMode)" and "same-key last server-saved
  write wins (no clock/ETag)";
  `src/domains/self/settings/self-settings.repository.integration.test.ts` › "retains both keys
  when overlapping different-key patches hit ON CONFLICT on first insert (single-connection
  scheduling)".
- `PATCH /project-units/:projectUnitId/book-details/:bookId` writes only the fields it names. A
  null or blank value clears a field, values are trimmed and refused when they hold a backslash,
  `|` or a line break, and the export leaves out a `\toc` line whose field is empty. Tests:
  `src/domains/book-details/book-details.types.test.ts` › "clears a field on empty string or null",
  "rejects values that could smuggle USFM syntax into the export, in every field" and "leaves an
  absent field absent, so the update does not touch it".
- Deleting a milestone deletes its verses, stored imports, assignments and recordings through
  foreign key cascades; the audio files are reclaimed later. A project with milestones can't be
  deleted (409). Tests: `src/domains/projects/projects-usfm-milestones.integration.test.ts` ›
  "keeps the normal DELETE guard for a project with milestones". No test covers the cascade.

## Async jobs

Workers run in `src/workers/standalone-worker.ts`, a process of its own (see the
[code map](code-map.md#workers)). [ai-suggestions-workflow.md](ai-suggestions-workflow.md)
describes the AI suggestion flow, but parts of it are out of date: the code queues by pericope,
each job is one verse, and the worker sends five jobs at a time.

- The API listens before it touches anything it depends on
  ([ADR 0001](adr/0001-listen-before-initializing-external-dependencies.md)): `serve()` runs
  first, the queue setup retries every 5 seconds until it works, and `GET /health` always answers
  200 (`src/index.ts`). A route that needs the queue answers 503 until `isQueueReady()` is true.
  **Grandfathered:** only the async export routes do (`src/domains/usfm/usfm.route.ts`); the AI
  queue endpoints answer 500. No test covers the startup order.
- Shutdown runs once: it stops the timers, stops taking connections while Assistant streams
  finish, then closes the queue dashboard's pool and stops the queue side by side and exits. The
  drain gets 5 seconds and the two pools at most 45 more (`src/lib/with-timeout.ts`); a pool that
  fails or hangs doesn't stop the other from closing, and the process then exits 1. Tests:
  `src/index.signals.test.ts` › "drains and exits only once when both shutdown signals arrive
  repeatedly", "still stops the runtime queue when closing the dashboard rejects" and "allows five
  seconds to drain and at most 45 more for both pools to close"; `src/index.shutdown.test.ts` ›
  "stops listener admission before settling active Assistant responses" and "force-closes
  connections and finishes when normal drain exceeds its bound".
- The worker fails fast instead of half running: it exits unless the R2 credentials are set and the
  exports bucket answers, so without R2 the AI trigger and the Bible text ingestion stop too. Every
  app instance runs a worker, and pg-boss hands each job to one of them. On Azure the worker stops
  when Kudu creates the `WEBJOBS_SHUTDOWN_FILE`, checked at startup and every second, as well as on
  a signal, and its queue close is bounded to fit the WebJob's 60-second stop wait
  (`src/workers/standalone-worker.ts`). Tests: `src/workers/standalone-worker.test.ts` › "honors a
  Kudu stop file created %s worker startup" and "drains recovery once and bounds a stalled queue
  close within the WebJob grace period".
- Each queue in `QUEUE_NAMES` (`src/lib/queue-names.ts`) dead-letters into `<name>-dlq`. `usfm-export`,
  `ai-suggestions` and `usfm-import-materialize` are exclusive, with fixed retries and expiry; the
  two DBL ingest queues use pg-boss's defaults. Setting up a queue never deletes one, never
  shortens retention and never changes a policy: a mismatch is logged and fixed offline with
  `npm run queue:migrate-policy`, which runs only on schema 26, so it has to happen before the
  schema upgrade (see the [dead-letter runbook](runbooks/worker-dead-letter-queues.md)).
  Tests: `src/lib/dead-letter-queues.test.ts` › "adds a DLQ to the current AI queue and keeps its
  retry contract", "creates the DLQ first and converges routing on an existing source queue" and
  "preserves longer retention and never updates immutable source policy".
- Dead-letter queues are watched, never consumed. The API counts every one when the queue is ready
  and every 60 seconds after, zero included
  ([queue-monitoring-alerts.md](runbooks/queue-monitoring-alerts.md)). Tests:
  `src/lib/dead-letter-queues.test.ts` › "emits metric with value 0 for zero-depth queues rather
  than silence" and "sweeps immediately, avoids overlap, waits for shutdown and stops its timer".
- On an exclusive queue, a job whose singleton key matches a waiting or active job isn't created,
  and the caller treats that as a duplicate: the same export from the same user answers 409, an AI
  verse or title already queued counts as queued, and a materialization already queued is
  accepted. Tests: `src/domains/ai-suggestions/ai-suggestions.service.test.ts` › "sends one job
  per verse, deduplicated per verse"; `src/workers/ingest-bible-text.worker.test.ts` › "accepts a
  duplicate materialisation retry that is already queued". No test covers the export's 409.
- Code that reads pg-boss's tables directly checks that the schema is version 46
  (`PG_BOSS_RUNTIME_SCHEMA_VERSION` in `src/lib/pg-boss-schema.ts`) and does nothing on any other.
  **Exception:** the offline policy migration (`src/lib/exclusive-worker-queue-migration.ts`)
  accepts only schema 26 and refuses 46. **Grandfathered:** the heartbeat's count of pending jobs
  (`src/workers/queue-heartbeat.ts`) doesn't check. Tests: `src/lib/dead-letter-queues.test.ts` ›
  "reports an explicit error and skips job queries for an unsupported schema";
  `src/workers/usfm-import-recovery.test.ts` › "does not inspect or enqueue against an unsupported
  pg-boss schema"; `src/lib/dead-letter-queues.integration.test.ts` › "refuses the
  schema-26-only policy migration after the schema upgrade".
- The queue dashboard at `/admin/queues` is for global SuperAdmins only: every request, including
  assets, data requests and form actions, passes `authenticateUser` and then `requireSuperAdmin`
  (`src/routes/admin-queues.route.ts`). Its actions aren't audited per user. It can't send or
  schedule a job to `usfm-export`, route a dead-letter queue to it, or use pg-boss's
  `__pgboss__send-it` queue, and an unreadable or ambiguous form is refused too, with 403
  (`src/lib/queue-dashboard.ts`). The export worker trusts the job's `requestedBy`, and the
  download checks only that, so only the project route may queue an export. Retry, cancel, resume
  and delete stay allowed because they reuse the job's existing payload. The block reads dashboard
  1.13.1's form fields, so check it again whenever `@pg-boss/dashboard` moves. Tests:
  `src/routes/admin-queues.route.test.ts` › "returns 401 without an authenticated user", "returns
  403 for an authenticated non-SuperAdmin", "denies raw delivery via %s even to a SuperAdmin" and
  "rejects unreadable or ambiguous submissions".
- Bible text ingestion can safely run again: verses upsert, a book counts as ingested only once all
  its chapters landed, and a failed chapter fails the whole job so it retries
  (`src/workers/ingest-bible-text.worker.ts`). Tests:
  `src/workers/ingest-bible-text.worker.test.ts` › "marks a failed chapter-list fetch as a job
  failure so pg-boss retries, instead of silently dropping the whole book", "does not mark a source
  book complete with %s" and "materialises a completed book before another book failure sends the
  job back for a retry".
- A pending USFM import stays pending until it becomes verses, and the recovery sweep keeps
  sending it unless a job for it is waiting or it sits in the dead-letter queue
  (`src/workers/usfm-import-recovery.ts`). Tests: `src/workers/usfm-import-recovery.test.ts` ›
  "leaves a dead-lettered book pending across sweeps and worker restarts while recovering other
  books" and "stops resubmitting when a previously queued job reaches the dead-letter queue".
- A request that queues work fails when its job can't be queued, so nothing is left half done: a
  milestone import queues its jobs inside the request's transaction, and creating a project from
  USFM rolls back. **Grandfathered:** a blank project, Add Milestone and moving a book log the
  failure and succeed, and nothing sends the ingestion again, so those books stay without text or
  chapter assignments (`src/domains/projects/projects.service.ts`,
  `src/domains/milestones/milestones.service.ts`). Tests:
  `src/domains/projects/projects.service.usfm-import.test.ts` › "fails the creation when the
  ingestion job cannot be queued, instead of leaving the import stranded" and "still creates a
  blank project when the ingestion job cannot be queued".
- An export job either stores its ZIP or throws, so pg-boss retries it and then dead-letters it,
  and the ZIP lives one hour. Tests: `src/workers/usfm-export.worker.test.ts` › "registers with
  batchSize 1 so per-job failures reach pg-boss" and "rejects when the blob upload fails, and still
  runs cleanup".
- AI suggestions are queued only while the project family (same source language, target language
  and organization) has at least `AI_ACTIVATION_THRESHOLD_VERSES` drafted verses and the chapter's
  AI switch is on. `queue-next` queues the pericope the translator is in and the next one, never
  past the chapter; `queue-pericopes` queues the named pericopes' empty verses and an eligible
  title. Verses that already have a draft or a suggestion are skipped. Tests:
  `src/domains/ai-suggestions/ai-suggestions.service.test.ts` › "queues the pericope the translator
  is in and the one after it", "does not cross the chapter boundary from the last pericope", "leaves
  out verses that already have a draft or a suggestion", "reports the threshold and queues nothing
  below it" and "queues nothing while the AI toggle is off for the chapter".
- Only the save that takes a family over the threshold queues the backfill, under an advisory lock
  (`claimActivationCrossing`). Tests:
  `src/domains/ai-suggestions/ai-suggestions.activation.service.test.ts` › "claims the crossing for
  the save that takes the family over the threshold" and "does not claim it for the save that lost
  the race, which finds the family already over".
- The AI trigger worker sends up to five jobs at once to fluent-ai's `suggestions`. Any failure
  fails the whole batch, and each job retries three times before it is dead-lettered. Results come
  back through `POST /ai-suggestions/internal/results` and replace the stored suggestion; the API
  keeps no job status, and clients poll `GET /ai-suggestions` and `GET /ai-suggestions/pericopes`.
  A title is stored only while it is still eligible. Tests:
  `src/lib/services/fluent-ai/fluent-ai.client.test.ts` › "throws an error when HTTP response is
  not ok"; `src/domains/ai-suggestions/ai-pericope.service.test.ts` › "completes stale range/set
  jobs as a no-op" and "does not cache a result when title eligibility is %s". No test covers the
  service key check on the internal routes.
- The repeated word check is a synchronous call with no queue. The API resolves
  `project_unit_id` to its project, checks the caller can read that project, and fills fluent-ai's
  `project_id` and `project_name` itself (fluent-api#420). Tests:
  `src/domains/ai-tools/ai-tools.route.test.ts` › "authorizes against the project that owns the
  unit, not the raw project_unit_id" and "returns 404 when the caller is not a member of the
  resolved project".
- Catalogue cursors never skip a committed write. Every write to languages, books and Bibles stamps
  `updated_at` from `next_catalogue_watermark()`, which keeps the stamps in commit order, so a
  client that syncs with `updatedAfter` doesn't miss rows
  ([catalogue-watermark.md](guides/catalogue-watermark.md)). An unchanged upsert keeps its stamp.
  Tests: `src/domains/catalogue-sync.watermark.allocator.integration.test.ts` › "pins DEFAULT,
  $onUpdate, and upsert conflict arms past the wall clock" and "books upsert does not stamp
  updatedAt on unchanged re-sync but still links"; `src/lib/updated-after-query.test.ts` › "rejects
  date-times without an explicit time zone".

## Feature flags and env

- Flags only tell clients what to show. `GET /config/features` (`src/routes/config.route.ts`)
  needs a session and always returns the four flags in `FLAGS` (`src/lib/features.ts`). Nothing
  else reads them, so a request is never refused because a flag is off, and each feature keeps its
  own permission checks (see the [feature flags proposal](features/feature-flags/feature-flags-suggestion.md)).
  If a flag ever has to gate the API, the check goes in the service. Tests:
  `src/routes/config.route.test.ts` › "returns 401 when the caller is not authenticated (no
  session)"; `src/lib/features.test.ts` › "returns exactly the known flag keys — no extras, none
  missing". No test pins that nothing else reads them.
- Each flag is one `EN_FEATURE_*` variable, read once at boot. `true`/`false`, `1`/`0`,
  `yes`/`no` and `on`/`off` are accepted, blank means unset, and anything else stops the process.
  Unset, `repeatedWordCheck` and `aiSuggestions` are on when fluent-ai is configured, and
  `sourceAudio` and `assistant` are off. Since `FLUENT_AI_URL` and `FLUENT_AI_KEY` are required,
  the first two are on wherever the API runs. Tests: `src/lib/features.test.ts` › "derives
  repeatedWordCheck = true when unset and AI is wired" and "keeps assistant = false when unset
  regardless of service wiring"; `src/env.test.ts` › "parses %s as %s".
- A new flag goes in `src/env.ts` (`EN_FEATURE_<NAME>`), in `FLAGS` and in the route's
  `featuresSchema`, then in `.env.example` and in fluent-web's `FeatureName` and
  `failClosedFeatures`. fluent-web reads flags fail closed from `GET /config/features`, as its
  [Feature flags](https://github.com/eten-tech-foundation/fluent-web/blob/main/docs/domain-rules.md#feature-flags)
  rules say. Tests: `src/lib/features.test.ts` › "env schema flags (camelCased) match
  the FLAGS registry keys", "registry keys (FLAGS) match the OpenAPI featuresSchema keys" and
  "every FLAGS entry points at a declared EN_FEATURE_* env var".
- `src/env.ts` validates the environment once, on import, and exits on any error, in the API, the
  worker and the scripts alike. Optional integrations degrade instead of blocking boot: without R2
  the async export and verse audio answer 503 and the worker won't start, without an Aquifer or
  YouVersion key their proxies answer 502, and a bad Assistant setting only turns the Assistant
  off. Tests: `src/env.test.ts` › "keeps blank and malformed values raw so they cannot fail global
  API boot" and "parses fine when R2 is not configured at all".
- `NODE_ENV=production` turns on Application Insights, makes the auth cookies cross-subdomain on
  `BETTER_AUTH_COOKIE_DOMAIN` and makes better-auth trust `https://*.fluent.bible`
  (`src/lib/auth.ts`, `src/lib/logger.ts`). CORS doesn't depend on it: in every environment it
  allows `FRONTEND_URL` and any origin that ends in `.fluent.bible` (`src/server/server.ts`). An
  origin with a port, such as `https://app.fluent.bible:8443`, doesn't end that way, so it passes
  only when it is `FRONTEND_URL`. Tests: `src/lib/logger.test.ts` › "turns off only the pg
  instrumentation before starting". No test covers the trusted origins or which origins CORS
  allows.
- Nothing migrates the database or creates a schema at boot. pg-boss runs with
  `createSchema: false` and `migrate: false`, and `src/db/scripts/bootstrap.ts` and
  `src/db/scripts/provision-db.ts` create the schemas and roles: the empty `pgboss` namespace is
  created by the superuser and owned by `api_user`, and no other role gets access.
  `npm run db:setup` runs the Drizzle migrations, then installs the pg-boss tables as the schema
  owner, under an advisory lock, and only into an empty namespace (`src/lib/pg-boss-lifecycle.ts`).
  It refuses a non-owner, a partial schema and schema 26. `npm run db:migrate` alone leaves the queue
  unable to start. Upgrading an existing schema 26 to 46 is a separate, owner-run step,
  `npm run queue:migrate-schema` ([db-provisioning-and-setup.md](db-provisioning-and-setup.md)).
  Tests: `src/lib/pg-boss-lifecycle.test.ts` › "installs schema under an advisory lock and treats
  reruns as a no-op", "serializes concurrent installs so the second caller sees
  already-installed", "refuses installation when the connected role is not the pgboss schema
  owner" and "releases the advisory lock when refusing legacy schema-26 upgrades". No test covers
  the boot path itself.
