import type { S3StorageOptions } from '@payloadcms/storage-s3'

import { s3Storage } from '@payloadcms/storage-s3'

import type { RemoteStore } from '../types.js'

type S3Config = S3StorageOptions['config']

export type S3StoreOptions = {
  acl?: S3StorageOptions['acl']
  bucket: string
  /** Anything else the AWS client takes. */
  config?: S3Config
  /**
   * The keys this environment holds for this bucket. Read-only is enough, and safest, for
   * every store except the current one.
   */
  credentials?: S3Config['credentials']
  /** For S3-compatible providers. */
  endpoint?: string
  region?: string
  /**
   * The bucket's public address, for a CDN or custom domain. A function gets the file's
   * full path.
   */
  url?: ((args: { filename: string; key: string }) => Promise<string> | string) | string
}

let instances = 0

const encodeKey = (key: string): string => key.split('/').map(encodeURIComponent).join('/')

const withoutSlash = (address: string): string => address.replace(/\/+$/, '')

/** A bucket on S3, or anything that speaks its API. */
export const s3Store = ({
  acl,
  bucket,
  config,
  credentials,
  endpoint,
  region,
  url,
}: S3StoreOptions): RemoteStore => {
  const given = endpoint ?? config?.endpoint
  const server =
    typeof given === 'string' || given instanceof URL ? withoutSlash(String(given)) : undefined
  const base =
    typeof url === 'string'
      ? withoutSlash(url)
      : server
        ? `${server}/${bucket}`
        : `https://${bucket}.s3.${region ?? String(config?.region ?? 'us-east-1')}.amazonaws.com`

  return {
    type: 'remote',
    bucket,
    createPlugin: (options, overrides) =>
      s3Storage({
        ...options,
        acl,
        bucket,
        // The official plugin caches clients by this key. A shared one would reuse the
        // credentials of whichever store asked first.
        clientCacheKey: `shared-uploads:${bucket}:${++instances}`,
        config: {
          ...(region ? { region } : {}),
          ...(endpoint ? { endpoint } : {}),
          ...config,
          ...((overrides.credentials ?? credentials)
            ? { credentials: (overrides.credentials ?? credentials) as S3Config['credentials'] }
            : {}),
        },
      }),
    getURL: ({ filename, key }) =>
      typeof url === 'function' ? url({ filename, key }) : `${base}/${encodeKey(key)}`,
    // On AWS a bucket's name is enough, because no two can share one.
    location: bucket ? `${server?.toLowerCase() ?? 'aws'}/${bucket}` : undefined,
  }
}
