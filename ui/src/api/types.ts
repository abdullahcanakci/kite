/**
 * The backend's API types, re-exported so screens import from one place. Never redeclare them here.
 * Type-only: `tsc -b` reads them through tsconfig.api.json, and no server code reaches the bundle.
 */
export type * from "../../../src/api/types";
