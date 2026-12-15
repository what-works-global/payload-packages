---
'@whatworks/payload-redirects': patch
---

Allow `@vercel/functions` v4 in the peer dependency range (now `>=2.2.0 <5`). v4's only breaking change is its Node.js 22 minimum; the Runtime Cache and tag-purge APIs the `/vercel` entry uses are unchanged. `@vercel/functions` 3.13 and later hash Runtime Cache keys differently, so the cached redirect list misses once after upgrading from an older version and is then repopulated from the list route.
