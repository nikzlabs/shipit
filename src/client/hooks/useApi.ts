

import { ApiError, requestJson } from "../utils/request-json.js";

export { ApiError };

export interface UseApiReturn {

  get: <T>(path: string) => Promise<T>;

  post: <T>(path: string, body?: unknown) => Promise<T>;

  patch: <T>(path: string, body: unknown) => Promise<T>;

  put: <T>(path: string, body: unknown) => Promise<T>;

  del: <T>(path: string) => Promise<T>;
}

// One object for every render: consumers put it, and its functions, in effect dependencies.
const api: UseApiReturn = {
  get: (path) => requestJson("GET", path),
  post: (path, body) => requestJson("POST", path, body),
  patch: (path, body) => requestJson("PATCH", path, body),
  put: (path, body) => requestJson("PUT", path, body),
  del: (path) => requestJson("DELETE", path),
};

export function useApi(): UseApiReturn {
  return api;
}
