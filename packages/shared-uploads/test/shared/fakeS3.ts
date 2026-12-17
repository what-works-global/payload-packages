import type { AddressInfo } from 'node:net'

import { createServer, type IncomingMessage } from 'node:http'

/** What a key may do. `read` covers every bucket it lists; `write` is bucket or bucket/folder. */
export type Key = { read?: string[]; write?: string[] }

export type Write = { allowed: boolean; by: string; key: string; method: string }

const bodyOf = async (req: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(chunk as Buffer)
  }
  const raw = Buffer.concat(chunks)
  if (!String(req.headers['content-encoding'] ?? '').includes('aws-chunked')) {
    return raw
  }
  const parts: Buffer[] = []
  let at = 0
  while (at < raw.length) {
    const end = raw.indexOf('\r\n', at)
    const size = Number.parseInt(raw.subarray(at, end).toString().split(';')[0], 16)
    if (!size) {
      break
    }
    parts.push(raw.subarray(end + 2, end + 2 + size))
    at = end + 2 + size + 2
  }
  return Buffer.concat(parts)
}

/**
 * A small S3 over real HTTP, so the official plugin and the AWS client run unmodified. Every
 * request is checked against its key's permissions, and every attempted write is recorded,
 * refused or not.
 */
export const startFakeS3 = async ({
  isPublic = () => false,
  keys,
  port: fixedPort = 0,
}: {
  isPublic?: (path: string) => boolean
  keys: Record<string, Key>
  port?: number
}) => {
  const files = new Map<string, { body: Buffer; type: string }>()
  const writes: Write[] = []
  const reads: string[] = []

  const server = createServer((req, res) => {
    void (async () => {
      // Browsers upload straight to the bucket from another origin.
      res.setHeader('Access-Control-Allow-Origin', '*')
      res.setHeader('Access-Control-Allow-Headers', '*')
      res.setHeader('Access-Control-Allow-Methods', '*')
      if (req.method === 'OPTIONS') {
        res.writeHead(204).end()
        return
      }
      const url = new URL(req.url ?? '/', 'http://fake')
      const path = decodeURIComponent(url.pathname.slice(1))
      const method = req.method ?? 'GET'
      const credential =
        /Credential=([^/]+)\//.exec(req.headers.authorization ?? '')?.[1] ??
        url.searchParams.get('X-Amz-Credential')?.split('/')[0] ??
        'anonymous'
      const key = keys[credential] ?? {}
      const bucket = path.split('/')[0]
      const canWrite = Boolean(
        key.write?.some((place) => path === place || path.startsWith(`${place}/`)),
      )
      const canRead =
        isPublic(path) ||
        canWrite ||
        Boolean(key.read?.includes(bucket) || key.write?.includes(bucket))
      const refuse = () => {
        res.writeHead(403, { 'content-type': 'application/xml' })
        res.end('<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>')
      }

      if (method === 'PUT' || method === 'DELETE' || method === 'POST') {
        const body = await bodyOf(req)
        writes.push({ allowed: canWrite, by: credential, key: path, method })
        if (!canWrite) {
          return refuse()
        }
        if (method === 'DELETE') {
          files.delete(path)
          res.writeHead(204).end()
          return
        }
        if (req.headers['if-none-match'] === '*' && files.has(path)) {
          res.writeHead(412).end()
          return
        }
        files.set(path, { type: String(req.headers['content-type'] ?? 'image/png'), body })
        res.writeHead(200, { ETag: '"new"' }).end()
        return
      }

      if (!canRead) {
        return refuse()
      }
      reads.push(path)
      const file = files.get(path)
      if (!file) {
        res.writeHead(404, { 'content-type': 'application/xml' })
        res.end(
          method === 'HEAD'
            ? undefined
            : '<Error><Code>NoSuchKey</Code><Message>x</Message></Error>',
        )
        return
      }
      const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '')
      const start = range ? Number(range[1]) : 0
      const end = range?.[2] ? Number(range[2]) : file.body.length - 1
      const body = file.body.subarray(start, end + 1)
      res.writeHead(range ? 206 : 200, {
        'accept-ranges': 'bytes',
        'content-length': body.length,
        'content-type': file.type,
        etag: `"${file.body.length}"`,
        ...(range ? { 'content-range': `bytes ${start}-${end}/${file.body.length}` } : {}),
      })
      res.end(method === 'HEAD' ? undefined : body)
    })()
  })
  await new Promise<void>((resolve) => server.listen(fixedPort, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  return {
    endpoint: `http://127.0.0.1:${port}`,
    files,
    reads,
    stop: () => new Promise((resolve) => server.close(resolve)),
    writes,
  }
}

export type FakeS3 = Awaited<ReturnType<typeof startFakeS3>>
