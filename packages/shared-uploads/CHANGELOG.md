# @whatworks/payload-shared-uploads

## 0.1.1

### Patch Changes

- 10a2159: Fixed a broken thumbnail after an image is cropped or replaced with one too small for a size. The size kept its old address although the file was gone. It now has none, so the admin shows the whole image. Records already saved this way are fixed when they're read.

## 0.1.0

### Minor Changes

- First release. Shows production's uploads in every environment without copying them, and stops any environment from deleting or replacing a file it didn't store. Built on the official S3 plugin.
