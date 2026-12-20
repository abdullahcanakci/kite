export interface Env {
  DB: D1Database;
  MAIL: R2Bucket;
  EMAIL: SendEmail;
  /** The built panel (ui/dist), served only through `servePanel`. */
  ASSETS: Fetcher;

  /** Cloudflare Access team domain, e.g. "your-team.cloudflareaccess.com". */
  ACCESS_TEAM_DOMAIN?: string;
  /** The Access application's audience (AUD) tag. */
  ACCESS_AUD?: string;
  /** Optional JWKS as JSON, used instead of fetching the team's keys. For tests. */
  ACCESS_JWKS?: string;
  /** Local development only: act as this owner on localhost when Access is not configured. */
  DEV_OWNER_EMAIL?: string;

  /*
   * Cloudflare setup automation (src/services/setup.ts). All optional: without the token and the
   * account id, setup reports itself unavailable and the panel shows the manual steps instead.
   */
  /** Secret (`wrangler secret put CLOUDFLARE_API_TOKEN`). Never logged, returned or stored. */
  CLOUDFLARE_API_TOKEN?: string;
  /** The account the project zones are in: 32 hex characters. */
  CLOUDFLARE_ACCOUNT_ID?: string;
  /** The Worker's script name, which routing rules point at; a Worker cannot read its own. Default "kite". */
  KITE_WORKER_NAME?: string;
  /** Name (or 32-hex id) of the queue delivery events go to. Default "kite-email-events". */
  KITE_EVENTS_QUEUE?: string;
}
