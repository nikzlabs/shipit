export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    /** The server's stable machine code, where the route sends one. */
    public code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Sends `body` as JSON when there is one, and throws an `ApiError` for a refused request. */
export async function requestJson<T>(method: string, path: string, body?: unknown): Promise<T> {
  const hasBody = body !== undefined;
  const res = await fetch(path, {
    method,
    headers: { Accept: "application/json", ...(hasBody ? { "Content-Type": "application/json" } : {}) },
    body: hasBody ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let message = res.statusText;
    let code: string | undefined;
    try {
      const answer = await res.json() as { error?: string; code?: unknown };
      if (answer.error) message = answer.error;
      if (typeof answer.code === "string") code = answer.code;
    } catch {
      // No JSON body: the status text stands.
    }
    throw new ApiError(res.status, message, code);
  }
  return res.json() as Promise<T>;
}
