import { ApiRequestError } from "../api/client";

/** A sentence to show for any error. */
export function errorText(error: unknown): string {
  if (error instanceof ApiRequestError) return error.message;
  if (error instanceof Error) return error.message;
  return "Something went wrong.";
}

export const isNotFound = (error: unknown) => error instanceof ApiRequestError && error.status === 404;
