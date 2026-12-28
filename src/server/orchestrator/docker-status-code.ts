/** The HTTP status that dockerode puts on an error, or 0. */
export function dockerStatusCode(err: unknown): number {
  return err && typeof err === "object" && "statusCode" in err ? Number(err.statusCode) : 0;
}
