export interface Env {
  ASSETS: Fetcher;
  KV: KVNamespace;
  VAPID_PUBLIC_KEY: string;
  /** Private key JWK as a JSON string (wrangler secret). */
  VAPID_PRIVATE_KEY: string;
  VAPID_SUBJECT: string;
}
