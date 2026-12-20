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
}
