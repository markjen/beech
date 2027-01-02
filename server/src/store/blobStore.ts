// Content-addressed blob storage for the Firestore backend (plan
// §4.5, #330): submission assets/previews/replacements and merch print
// designs are too large / too immutable for Firestore docs, so the doc
// carries a BlobRef and the bytes live in Cloud Storage. Sand stays in
// Firestore sand/current subdocs (same-tx atomicity with metadata).
//
// Object names are content-addressed and immutable:
//   {namespace}/sha256/{sha256-of-bytes}
// A put is create-only (GCS ifGenerationMatch=0): re-putting the same
// bytes finds the existing object and returns its generation, never a
// new generation of different bytes under the same name. The doc ref
// records {blobRef, blobSha256, bytes, generation}; generation is the
// GCS object generation observed at put/head time (null when the ref
// was minted by the migrator without an upload — the verifier then
// checks hash/size only, and a later put/head fills it in).
//
// Write order at every call site is object first, then the Firestore
// doc referencing it (plan §4.5): a crash between leaves an orphan
// object for the sweep, never a doc pointing at missing bytes.
// Orphans are content-addressed, so a retry dedupes onto the same
// object instead of accumulating copies.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export type BlobNamespace = 'submission-assets' | 'merch-designs';

export interface BlobRef {
  /** object name inside the bucket, e.g. submission-assets/sha256/<hex> */
  blobRef: string;
  blobSha256: string;
  bytes: number;
  /** GCS object generation, as a decimal string; null until observed */
  generation: string | null;
}

export interface BlobObject {
  bytes: Uint8Array;
  generation: string;
}

export interface BlobStore {
  /** Create-only put; returns the ref with the object's generation. */
  put(namespace: BlobNamespace, bytes: Uint8Array, opts?: { contentType?: string }): Promise<BlobRef>;
  /** Bytes + generation, hash/size verified against the ref; null = absent. */
  get(ref: BlobRef): Promise<BlobObject | null>;
  /** Generation if the object exists and matches the ref, else null. */
  head(ref: BlobRef): Promise<string | null>;
}

export const blobSha256 = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

export function blobRefFor(namespace: BlobNamespace, bytes: Uint8Array): BlobRef {
  const sha = blobSha256(bytes);
  return {
    blobRef: `${namespace}/sha256/${sha}`,
    blobSha256: sha,
    bytes: bytes.byteLength,
    generation: null,
  };
}

const NAMESPACES: readonly string[] = ['submission-assets', 'merch-designs'];

/**
 * Validate a ref read off a doc. Accepts the canonical form and the
 * migrator's pre-blob-wave form (blobs/{table}/{sha}), translating the
 * latter to its namespace so already-copied staging targets stay
 * readable. Anything else is data divergence, not a lookup miss.
 */
export function parseBlobRef(value: unknown): BlobRef {
  const v = (value ?? {}) as Record<string, unknown>;
  const sha = v.blobSha256;
  const bytes = v.bytes;
  const rawRef = v.blobRef;
  if (typeof sha !== 'string' || !/^[0-9a-f]{64}$/.test(sha)) {
    throw new Error('blob ref has no valid blobSha256');
  }
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error('blob ref has no valid byte count');
  }
  if (typeof rawRef !== 'string' || !rawRef) throw new Error('blob ref has no blobRef');
  let blobRef = rawRef;
  const legacy = /^blobs\/(item_submissions|merch_lines)\/([0-9a-f]{64})$/.exec(rawRef);
  if (legacy) {
    if (legacy[2] !== sha) throw new Error('blob ref name does not match its sha256');
    blobRef = `${legacy[1] === 'item_submissions' ? 'submission-assets' : 'merch-designs'}/sha256/${sha}`;
  } else {
    const m = /^([a-z-]+)\/sha256\/([0-9a-f]{64})$/.exec(rawRef);
    if (!m || !NAMESPACES.includes(m[1]) || m[2] !== sha) {
      throw new Error(`blob ref is not a canonical content-addressed name: ${rawRef}`);
    }
  }
  const generation = v.generation;
  if (generation !== null && generation !== undefined && typeof generation !== 'string') {
    throw new Error('blob ref generation is not a string');
  }
  return { blobRef, blobSha256: sha, bytes, generation: generation ?? null };
}

function verifyBytes(ref: BlobRef, bytes: Uint8Array): void {
  if (bytes.byteLength !== ref.bytes || blobSha256(bytes) !== ref.blobSha256) {
    throw new Error(
      `blob ${ref.blobRef} content does not match its ref (size/hash divergence)`,
    );
  }
}

/** In-memory fake: same create-only/generation semantics, no network. */
export class MemoryBlobStore implements BlobStore {
  objects = new Map<string, { bytes: Buffer; generation: string }>();
  private nextGeneration = 1;

  async put(namespace: BlobNamespace, bytes: Uint8Array): Promise<BlobRef> {
    const ref = blobRefFor(namespace, bytes);
    const existing = this.objects.get(ref.blobRef);
    if (existing) {
      verifyBytes(ref, existing.bytes);
      return { ...ref, generation: existing.generation };
    }
    const generation = String(this.nextGeneration++);
    this.objects.set(ref.blobRef, {
      bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      generation,
    });
    return { ...ref, generation };
  }

  async get(ref: BlobRef): Promise<BlobObject | null> {
    const parsed = parseBlobRef(ref);
    const hit = this.objects.get(parsed.blobRef);
    if (!hit) return null;
    verifyBytes(parsed, hit.bytes);
    if (parsed.generation !== null && parsed.generation !== hit.generation) {
      throw new Error(`blob ${parsed.blobRef} generation divergence`);
    }
    return { bytes: new Uint8Array(hit.bytes), generation: hit.generation };
  }

  async head(ref: BlobRef): Promise<string | null> {
    const parsed = parseBlobRef(ref);
    const hit = this.objects.get(parsed.blobRef);
    if (!hit) return null;
    verifyBytes(parsed, hit.bytes);
    if (parsed.generation !== null && parsed.generation !== hit.generation) {
      throw new Error(`blob ${parsed.blobRef} generation divergence`);
    }
    return hit.generation;
  }
}

// ---------------------------------------------------------------- GCS

export type BlobTokenProvider = () => Promise<string>;

const STORAGE_SCOPE = 'https://www.googleapis.com/auth/devstorage.read_write';

/**
 * ADC access token, mirroring the Play/FCM patterns already in the
 * server: GOOGLE_APPLICATION_CREDENTIALS (service-account or
 * authorized-user JSON) when set, else the Cloud Run metadata server.
 * No key material is logged or returned beyond the bearer token.
 */
export function adcTokenProvider(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): BlobTokenProvider {
  let cached: { value: string; until: number } | null = null;
  return async () => {
    if (cached && cached.until > Date.now()) return cached.value;
    let token: string;
    let expiresIn = 3600;
    const credPath = env.GOOGLE_APPLICATION_CREDENTIALS;
    if (credPath) {
      const cred = JSON.parse(await readFile(credPath, 'utf8')) as Record<string, string>;
      if (cred.type === 'service_account') {
        const { SignJWT, importPKCS8 } = await import('jose');
        const now = Math.floor(Date.now() / 1000);
        const assertion = await new SignJWT({ scope: STORAGE_SCOPE })
          .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
          .setIssuer(cred.client_email)
          .setAudience(cred.token_uri ?? 'https://oauth2.googleapis.com/token')
          .setIssuedAt(now)
          .setExpirationTime(now + 3600)
          .sign(await importPKCS8(cred.private_key, 'RS256'));
        const res = await fetchImpl(cred.token_uri ?? 'https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion,
          }),
        });
        if (!res.ok) throw new Error(`blob token (service account): ${res.status}`);
        const j = (await res.json()) as { access_token: string; expires_in?: number };
        token = j.access_token;
        expiresIn = j.expires_in ?? expiresIn;
      } else if (cred.type === 'authorized_user') {
        const res = await fetchImpl('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: cred.client_id,
            client_secret: cred.client_secret,
            refresh_token: cred.refresh_token,
          }),
        });
        if (!res.ok) throw new Error(`blob token (authorized user): ${res.status}`);
        const j = (await res.json()) as { access_token: string; expires_in?: number };
        token = j.access_token;
        expiresIn = j.expires_in ?? expiresIn;
      } else {
        throw new Error(`unsupported GOOGLE_APPLICATION_CREDENTIALS type: ${cred.type ?? 'unknown'}`);
      }
    } else {
      const res = await fetchImpl(
        `http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token?scopes=${encodeURIComponent(STORAGE_SCOPE)}`,
        { headers: { 'Metadata-Flavor': 'Google' } },
      );
      if (!res.ok) throw new Error(`blob token (metadata): ${res.status}`);
      const j = (await res.json()) as { access_token: string; expires_in?: number };
      token = j.access_token;
      expiresIn = j.expires_in ?? expiresIn;
    }
    cached = { value: token, until: Date.now() + Math.max(60, expiresIn - 120) * 1000 };
    return token;
  };
}

/**
 * Real Cloud Storage adapter over the XML API (no new dependency).
 * Puts are create-only via x-goog-if-generation-match: 0; a 412 means
 * the content-addressed object already exists, and its generation is
 * read back and verified. The bucket must already exist (Terraform,
 * plan §11) — this adapter never creates buckets or deletes objects.
 */
export class GcsBlobStore implements BlobStore {
  constructor(
    private bucket: string,
    private opts: { fetchImpl?: typeof fetch; tokenProvider?: BlobTokenProvider } = {},
  ) {
    if (!bucket || bucket.includes('/')) throw new Error('blob bucket name is required');
  }

  private get fetchImpl(): typeof fetch {
    return this.opts.fetchImpl ?? fetch;
  }

  private async headers(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    const token = await (this.opts.tokenProvider ?? adcTokenProvider())();
    return { Authorization: `Bearer ${token}`, ...extra };
  }

  private objectUrl(blobRef: string): string {
    const encoded = blobRef.split('/').map(encodeURIComponent).join('/');
    return `https://storage.googleapis.com/${encodeURIComponent(this.bucket)}/${encoded}`;
  }

  async put(namespace: BlobNamespace, bytes: Uint8Array, opts?: { contentType?: string }): Promise<BlobRef> {
    const ref = blobRefFor(namespace, bytes);
    const res = await this.fetchImpl(this.objectUrl(ref.blobRef), {
      method: 'PUT',
      headers: await this.headers({
        'Content-Type': opts?.contentType ?? 'application/octet-stream',
        'Content-Length': String(bytes.byteLength),
        'x-goog-if-generation-match': '0',
        'x-goog-meta-sha256': ref.blobSha256,
      }),
      body: new Uint8Array(bytes),
    });
    if (res.status === 412) {
      // Already there (content-addressed dedupe / retry): verify and
      // return the standing generation.
      const generation = await this.head(ref);
      if (generation === null) {
        throw new Error(`blob ${ref.blobRef} put precondition failed but object is absent`);
      }
      return { ...ref, generation };
    }
    if (!res.ok) throw new Error(`blob put ${ref.blobRef}: ${res.status}`);
    const generation = res.headers.get('x-goog-generation');
    if (!generation) throw new Error(`blob put ${ref.blobRef}: no generation in response`);
    return { ...ref, generation };
  }

  async get(ref: BlobRef): Promise<BlobObject | null> {
    const parsed = parseBlobRef(ref);
    const res = await this.fetchImpl(this.objectUrl(parsed.blobRef), {
      headers: await this.headers(),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`blob get ${parsed.blobRef}: ${res.status}`);
    const generation = res.headers.get('x-goog-generation');
    if (!generation) throw new Error(`blob get ${parsed.blobRef}: no generation in response`);
    if (parsed.generation !== null && parsed.generation !== generation) {
      throw new Error(`blob ${parsed.blobRef} generation divergence`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    verifyBytes(parsed, bytes);
    return { bytes, generation };
  }

  async head(ref: BlobRef): Promise<string | null> {
    const parsed = parseBlobRef(ref);
    const res = await this.fetchImpl(this.objectUrl(parsed.blobRef), {
      method: 'HEAD',
      headers: await this.headers(),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`blob head ${parsed.blobRef}: ${res.status}`);
    const generation = res.headers.get('x-goog-generation');
    if (!generation) throw new Error(`blob head ${parsed.blobRef}: no generation in response`);
    if (parsed.generation !== null && parsed.generation !== generation) {
      throw new Error(`blob ${parsed.blobRef} generation divergence`);
    }
    const length = res.headers.get('content-length');
    if (length !== null && Number(length) !== parsed.bytes) {
      throw new Error(`blob ${parsed.blobRef} size divergence`);
    }
    const metaSha = res.headers.get('x-goog-meta-sha256');
    if (metaSha !== null && metaSha !== parsed.blobSha256) {
      throw new Error(`blob ${parsed.blobRef} metadata sha256 divergence`);
    }
    return generation;
  }
}

/**
 * Blob store from explicit env (plan §11 BLOB_BUCKET). No ambient
 * bucket fallback, and a beech-prod bucket is refused until the
 * Stage 5 / D15 cutover decision, mirroring the Firestore guard.
 */
export function openBlobStoreFromEnv(env: NodeJS.ProcessEnv): BlobStore {
  const bucket = env.BLOB_BUCKET;
  if (!bucket) {
    throw new Error('DATA_BACKEND=firestore requires explicit BLOB_BUCKET (Firestore migration #330)');
  }
  if (bucket.startsWith('beech-prod')) {
    throw new Error('refusing blob bucket in beech-prod until the Stage 5 cutover decision');
  }
  return new GcsBlobStore(bucket, { tokenProvider: adcTokenProvider(env) });
}
