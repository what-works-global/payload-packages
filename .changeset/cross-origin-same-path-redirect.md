---
'@whatworks/payload-redirects': patch
---

A redirect to another domain with the same path (`/course/foo` → `https://other.com/course/foo`) now fires. The self-redirect check compared only the path and query, ignoring the host, so it skipped these as loops. It now treats a destination as a self-redirect only when it's on the request's own origin too.
