/** The reason a refused request gives in `{ error }`, or its status when it gives none. */
export async function responseError(res: Response): Promise<Error> {
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  return new Error(body?.error ?? `HTTP ${res.status}`);
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
