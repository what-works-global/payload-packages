---
'@whatworks/payload-shared-uploads': patch
---

Fixed a broken thumbnail after an image is cropped or replaced with one too small for a size. The size kept its old address although the file was gone. It now has none, so the admin shows the whole image. Records already saved this way are fixed when they're read.
