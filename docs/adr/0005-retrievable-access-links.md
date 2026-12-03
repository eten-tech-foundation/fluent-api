# Access Links are stored encrypted and retrievable, not hashed and shown once

The usual way to handle a bearer credential is to store only a hash and show the secret once. We chose not to do that for Project-Level User Access Links.

Project-Level Users are non-technical translators without email. They lose links all the time: a browser gets cleared, someone gets a new phone, a WhatsApp chat is deleted. With show-once links, re-sharing would mean regenerating the link. Regenerating breaks the link the translator already has saved and signs out every device. The PM would also need a new link for every routine "send it to me again" request. That cuts against the whole purpose of the feature, which is to remove friction from signing in.

**Decision:** we store each Access Link token encrypted with a dedicated key (`ACCESS_LINK_ENCRYPTION_KEY`), plus an HMAC lookup hash used for validation. A Project Manager, Org Manager or SuperAdmin can reveal the link or its QR code again at any time. Each reveal is written to `auth_audit_log` as `access_link.viewed`.

**Consequences:**

- Anyone with manager access to the project can retrieve a working sign-in link for its PL Users. This is acceptable because PL Users hold only Translator or Observer permissions in that project, and managers already have more power than that.
- If the encryption key and the database leak together, every active link is exposed. To mitigate this, regenerating a link revokes it immediately, and rotating the key means re-encrypting the active rows.
- Do not "harden" this by switching to hash-only storage without also designing a way to re-share links that doesn't rotate them. Otherwise the problem described above comes back.
