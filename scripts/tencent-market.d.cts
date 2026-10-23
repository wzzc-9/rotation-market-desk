export function createTencentMarketClient(options?: {
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  cooldownMs?: number;
  endpoints?: string[];
}): <T>(path: string) => Promise<T>;

export const fetchTencentMarketJson: <T>(path: string) => Promise<T>;
