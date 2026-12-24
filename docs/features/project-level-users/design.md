# Project-Level Users — design

Status: draft for review · Issue: [#47](https://github.com/eten-tech-foundation/fluent-api/issues/47) · ADR: [0005](../../adr/0005-retrievable-access-links.md)

## Problem

Usability testing showed that email-and-password login stops many of the people Fluent is built for. Many mother-tongue translators are not comfortable with technology, some have no email address, and first sign-ins have taken up to 10 minutes. These translators are often handed a device that their Project Manager has set up for oral recording. They should not have to create or keep up an email account.

## Goal

A **Project-Level User** (PL User) has no email address and no password. They sign in by opening an **Access Link**, which the PM shares with them as a URL or a QR code. Once signed in, they work exactly like a normal user with the same role, and they land on the same page that role normally sees. First-visit terms acceptance is the only extra step. (See `CONTEXT.md` for both terms.)

## Decisions

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | **Real BetterAuth principal.** A PL User has an `auth_user` row, a `users` row and normal Role Grants. Opening an Access Link creates an ordinary BetterAuth session. There is no second token-auth path: authz, sessions and audit stay as they are.                                                                                                                                                                          |
| D2  | **Roles:** Project Translator or Project Observer only. A PL User can never hold PM, Org Manager, Org Member-with-powers or SuperAdmin roles. An "edit everything" checker role is a separate concern and is not part of this feature.                                                                                                                                                                                         |
| D3  | **Project scope:** each PL User is created in a single Project. The model does not tie them to that project, so assigning an existing PL User to another project later needs no schema change.                                                                                                                                                                                                                                 |
| D4  | **Org Member anchor:** PL Users get the usual `Org Member` anchor grant, which carries no permissions, so they stay eligible for project grants (D3).                                                                                                                                                                                                                                                                          |
| D5  | **Visibility:** PL Users are hidden from `GET /organizations/{orgId}/users` (filtered on `kind`). They appear in the project user list with an "Access link" badge, and in the drafter and peer-checker pickers like any Translator.                                                                                                                                                                                           |
| D6  | **Managers:** the project's Project Manager, any Org Manager of the org, and SuperAdmin can create, view the link for, regenerate, revoke and restore PL Users.                                                                                                                                                                                                                                                                |
| D7  | **Access Link is a standing link.** It can be reused until it is regenerated or revoked, and each open creates a session. It is not single-use and does not expire on a timer.                                                                                                                                                                                                                                                 |
| D8  | **Retrievable link.** Managers can view or copy the link and QR code at any time. The token is stored encrypted, not hashed. See ADR 0005.                                                                                                                                                                                                                                                                                     |
| D9  | **Sign-in mechanism.** A small custom BetterAuth plugin exposes `POST /api/auth/sign-in/access-link`. BetterAuth's `magicLink` plugin is not used, because its tokens are single-use with a fixed expiry. The `/sign-in/` prefix means the existing after-hooks and audit logging apply.                                                                                                                                       |
| D10 | **Identity fields.** `email = pl-<uuid>@fluent.invalid`. The `.invalid` TLD is reserved by RFC 2606, so the address can never be delivered to, but it is still syntactically valid for Zod and BetterAuth. `username = pl-<shortid>`. The display name goes in `firstName`, and `lastName` is optional. A new column `users.kind` (`standard`, `project_level`) is the only flag code checks; nothing checks the email domain. |
| D11 | **Email stays the lookup key.** The synthetic email is unique and non-null, so the email-based user lookups that exist today (API `authenticate.ts`, fluent-web, fluent-mobile) keep working unchanged. Moving lookups to `authUserId` is out of scope.                                                                                                                                                                        |
| D12 | **The email can't be changed.** The API rejects any change to `email` on a `project_level` user, whoever sends it. Only the system sets it, at creation.                                                                                                                                                                                                                                                                       |
| D13 | **No email is ever sent** to a PL User. Password reset, 2FA OTP, magic-link invitations and notifications refuse or skip them explicitly, based on `kind`.                                                                                                                                                                                                                                                                     |
| D14 | **UI for email and account settings.** Wherever fluent-web would show a PL User's email (profile, edit profile, user lists), it shows an "Access link" label in its place. It never shows the synthetic address. Change-password, 2FA, passkey and forgot-password controls are hidden.                                                                                                                                        |
| D15 | **Revoke:** sets `users.status = inactive`, deletes all of the user's sessions, and invalidates the link. **Restore:** sets status back to active and issues a **new** link.                                                                                                                                                                                                                                                   |
| D16 | **Regenerate:** issues a new link, invalidates the old one, and deletes all existing sessions, so any device still holding the old link is cut off.                                                                                                                                                                                                                                                                            |
| D17 | **No hard delete** in v1. Assignments, content edits and audit rows stay attributed to the user.                                                                                                                                                                                                                                                                                                                               |
| D18 | **Session length** is the same as for normal web users (`BETTER_AUTH_SESSION_EXPIRY_SECONDS`, sliding). If a session expires, the user opens the link again.                                                                                                                                                                                                                                                                   |
| D19 | **Terms acceptance.** On first sign-in, before anything else, a splash page introduces Fluent, links to the terms and privacy policy, and has a **Continue** button. Closing the tab counts as not accepting. Acceptance is stored as `users.termsAcceptedAt` and `users.termsVersion`, so changing the terms prompts again. In v1 this applies to PL Users only.                                                              |
| D20 | **Create form** has a display name (required, unique among PL Users in the project, case-insensitive) and a role (Translator or Observer). The link and QR code appear as soon as the user is created. There are no other fields.                                                                                                                                                                                              |
| D21 | **Another user already signed in.** If a different user is signed in in that browser (for example, a PM setting up the device), fluent-web asks "You're signed in as _X_. Continue as _Y_?" before replacing the session. If nobody is signed in, or the same user is, it signs in straight away.                                                                                                                              |
| D22 | **Audit.** The following events go to `auth_audit_log` with the acting manager's user id: `access_link.created`, `access_link.viewed` (whenever the link or QR is revealed or copied), `access_link.regenerated`, `access_link.revoked` and `access_link.restored`. Sign-ins are already logged by the existing `session.created` hook.                                                                                        |
| D23 | **No cap** on the number of PL Users per project.                                                                                                                                                                                                                                                                                                                                                                              |
| D24 | **v1 is web only.** Mobile sign-in is a follow-up (see below).                                                                                                                                                                                                                                                                                                                                                                 |

## Design

### Data model

- `users.kind`: a new enum `user_kind` (`standard`, `project_level`), NOT NULL, default `standard`.
- `users.termsAcceptedAt` (timestamptz, nullable) and `users.termsVersion` (varchar, nullable).
- A new table `access_links`:
  - `id`
  - `userId` (FK `users`, unique where active)
  - `tokenCiphertext`
  - `tokenLookupHash` (unique, for O(1) validation)
  - `createdBy`
  - `createdAt`
  - `revokedAt`

  Each user has at most one active row. Regenerating sets `revokedAt` on the old row and inserts a new one.

- The token is 32 random bytes, base64url-encoded. Validation looks up the row by `tokenLookupHash` (an HMAC of the token using the server secret). Retrieval decrypts `tokenCiphertext` with a dedicated key, `ACCESS_LINK_ENCRYPTION_KEY`.

### Terms acceptance

- One version covers the terms and the privacy policy. It is `CURRENT_TERMS_VERSION`, in `src/domains/users/terms-acceptance/terms-acceptance.constants.ts`: the day their text was added to fluent-web.
- To change the terms, put the new text live in fluent-web first, then change the version. In the other order, people would accept the new version while reading the old text.
- `POST /users/me/terms-acceptance` writes to the caller's own row only. Sending the current version again returns the date it was first accepted and changes nothing. Any other version gets 409.
- `GET /users/email/{email}`, where clients load the signed-in user (D11), adds `termsAcceptedAt`, `termsVersion` and `currentTermsVersion` to the caller's own profile and to nobody else's. The first two are null until the first acceptance.
- A client asks while `termsVersion` is not `currentTermsVersion`. It sends the `currentTermsVersion` its screen was opened with, even if the profile was loaded again since then. On a 409 it loads the profile and asks again.
- Only the latest acceptance is kept.
- Asking is the client's job (D19). The other endpoints work the same before and after the acceptance.

### API

All endpoints are project-scoped and are authorized by a grant that includes PM powers (D6). They live under `/projects/{projectId}/access-users`.

| Method | Path                                                          | Purpose                                                                                                                                                           |
| ------ | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/projects/{projectId}/access-users`                          | Create a PL User: `{ displayName, role }`. Creates the auth_user, users row, Org Member anchor, project grant and access link. Returns the user and the link URL. |
| GET    | `/projects/{projectId}/access-users/{userId}/link`            | Reveal the link URL. Writes `access_link.viewed` to the audit log.                                                                                                |
| POST   | `/projects/{projectId}/access-users/{userId}/link/regenerate` | D16                                                                                                                                                               |
| POST   | `/projects/{projectId}/access-users/{userId}/revoke`          | D15                                                                                                                                                               |
| POST   | `/projects/{projectId}/access-users/{userId}/restore`         | D15. Returns the new link.                                                                                                                                        |
| PATCH  | `/projects/{projectId}/access-users/{userId}`                 | Rename the user (`displayName`) or change the role (Translator ↔ Observer).                                                                                       |
| POST   | `/users/me/terms-acceptance`                                  | Records `{ termsVersion }` (any user).                                                                                                                            |

The reveal, regenerate, revoke, restore and PATCH routes take the `{userId}` of a PL User with a Translator or Observer role in the project; any other user gets 404. The create, reveal, regenerate and restore return the link with `Cache-Control: no-store`. Revoke returns 204, and the PATCH returns `{ user, role }`. A new role replaces every role the user has in the project. A display name another PL User of the project has gets 409. A revoked user gets 409 from every route but restore, and restore gets 409 for a user who is not revoked. Without `ACCESS_LINK_ENCRYPTION_KEY`, the routes that return a link answer 503. Regenerate, revoke and restore delete the user's sessions, and from then on a route that needs a signed-in user answers 401 to that session's cookie or bearer token.

Auth plugin endpoint: `POST /api/auth/sign-in/access-link { token }`. It validates that the link is active and the user status is not `inactive`, creates a session, and then checks the link again: if a manager replaced or revoked it in the meantime, the session is deleted and the answer is the same 401 as for a revoked link. The endpoint is rate-limited like `/sign-in`. The response matches other sign-ins, so a bearer token is available later for mobile.

Changes to existing endpoints:

- `GET /organizations/{orgId}/users` excludes `kind = project_level`.
- `GET /projects/{projectId}/users` includes `kind`.
- `GET /projects/{projectId}/users` shows a PL User by display name and includes each user's `status`.
- `DELETE /projects/{projectId}/users/{userId}`, `DELETE /organizations/{orgId}/users/{userId}` and `DELETE /users/{id}` answer 409 for a PL User. Revoke instead (D17).
- `PATCH /users/{id}` answers 400 to any change of a PL User's `email` (D12), `username`, `firstName`, `lastName` or `status`, whoever sends it. Managers rename, revoke and restore through the routes above. Sending a stored value again is not a change.
- Email-sending services guard on `kind` (D13).

### fluent-web

- **Route `/a/:token`:**
  - If a different user is signed in, ask before switching (D21).
  - Call the sign-in endpoint.
  - If the user has not accepted the current terms version, show the splash page (D19).
  - Then redirect to the normal post-login landing page.
  - If the link is invalid or revoked, show a plain message: "This link no longer works. Ask your project manager for a new one."
- **Project users page:**
  - "Add translator without email" action, with the D20 form.
  - "Access link" badge on PL Users.
  - Per-row actions: show link and QR code (rendered client-side), copy, regenerate, revoke or restore, rename.
- **Display rules (D14):**
  - Show the "Access link" label instead of the email in `UserProfile`, `EditProfile`, `ListUsers`/`UsersWrapper` and `AssignProjectUsers`.
  - Hide account-security controls.
  - The email field in `UserModal` and `EditProfile` is not editable for PL Users.

### Security notes

- Anyone with a leaked link can act as that PL User inside one project, with Translator or Observer permissions only. Regenerating the link removes that access immediately (D16).
- Links are bearer secrets inside a URL. The `/a/:token` page must not load third-party scripts, must set `Referrer-Policy: no-referrer`, and must remove the token from the address bar (`history.replaceState`) once it has been exchanged.
- Link views are audited (D22) because anyone with manager access can retrieve the link.

## Out of scope

- Converting a PL User into a standard account.
- Assigning a PL User to more than one project in the UI (the model allows it, per D3).
- Offline-first authentication and device binding.
- Roles other than Translator and Observer, and an "edit everything" checker role.
- Moving user lookup from email to `authUserId`.
- Terms acceptance for standard users.
- Hard deletion of PL Users.

## Mobile follow-up (separate ticket)

Authorization works unchanged on mobile. Sign-in needs these changes:

1. `LoginScreen` is email and password only. It needs a sign-in path through a deep link or an in-app QR scan.
2. Accounts are keyed by email (`signInAddUser`). The account switcher must show the display name, not the synthetic email.
3. Re-authenticating after a session expires asks for a password with the email locked. PL Users need a "scan or open your link again" prompt instead.
4. The 60-day mobile session extension only fires on `/sign-in*` with mobile headers. D9's path keeps this working, but it needs a test.
5. The sign-in must return a bearer token for mobile, not only a cookie and redirect.

## Acceptance criteria

- A PM creates a PL User with a display name and role, and gets a link and QR code right away.
- Opening the link in a fresh browser shows the terms splash once, then the PL User's normal landing page. They can do everything a Translator or Observer can do in that project, and nothing outside it.
- Opening the link again after the session expires signs the user back in.
- Regenerating the link makes the old link fail and signs out every existing session. Revoking does the same, and restoring issues a working new link.
- PL Users do not appear in the org user list. They do appear in the project list with a badge, and in the assignment pickers.
- No email is ever attempted to a `@fluent.invalid` address. The API rejects email changes for PL Users.
- The synthetic email is never shown in fluent-web.
- Every link create, view, regenerate, revoke and restore is in `auth_audit_log` with the actor.
- Org Managers and SuperAdmins can do everything a PM can. Translators and Observers cannot do any of it.
