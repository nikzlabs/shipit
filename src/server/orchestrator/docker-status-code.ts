/** The HTTP status that dockerode puts on an error; 0 when there is none. */
export function dockerStatusCode(err: unknown): number {
  return err && typeof err === "object" && "statusCode" in err ? Number(err.statusCode) : 0;
}
