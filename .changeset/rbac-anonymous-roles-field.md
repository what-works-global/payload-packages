---
'@whatworks/payload-rbac': patch
---

Security: the generated roles field now denies writes from requests without a user. Previously, on a user collection with public `create` (self-registration), an anonymous signup could include `roles` and keep them, so anyone could register as an administrator. Local API seeds, init scripts and the first-user registration are unaffected — they run with `overrideAccess: true`, which skips field access. Reported by Dickson Wu (SEAL & CertiK).
