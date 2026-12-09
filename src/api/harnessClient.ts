import { HarnessConfig } from '../config/configManager';

export class HarnessApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly endpoint: string
  ) {
    super(message);
    this.name = 'HarnessApiError';
  }
}

interface ReadOptions {
  signal?: AbortSignal;
  retryRateLimit?: boolean;
  allowEmptyBody?: boolean;
}

export class HarnessClient {
  constructor(private readonly config: HarnessConfig) {}

  private get headers(): Record<string, string> {
    return {
      'x-api-key': this.config.apiKey,
      'Content-Type': 'application/json',
      'Harness-Account': this.config.accountIdentifier,
    };
  }

  private url(path: string, params: Record<string, string> = {}): string {
    const qs = new URLSearchParams({
      accountIdentifier: this.config.accountIdentifier,
      orgIdentifier:     this.config.orgIdentifier,
      projectIdentifier: this.config.projectIdentifier,
      ...params,
    });
    return `${this.config.baseUrl}${path}?${qs}`;
  }

  async get<T>(path: string, params: Record<string, string> = {}, options?: ReadOptions): Promise<T> {
    return this.request<T>('GET', this.url(path, params), undefined, 0, options);
  }

  async post<T>(path: string, body: unknown, params: Record<string, string> = {}): Promise<T> {
    return this.request<T>('POST', this.url(path, params), body);
  }

  private async request<T>(
    method: string, url: string, body?: unknown, attempt = 0, options?: ReadOptions
  ): Promise<T> {
    // A caller can supply a deadline shared across a batch of requests.
    const controller = new AbortController();
    const timeoutId = options?.signal ? undefined : setTimeout(() => controller.abort(), 30000);

    try {
      const res = await fetch(url, {
        method,
        headers: this.headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: options?.signal ?? controller.signal,
      });

      clearTimeout(timeoutId);

      if (res.status === 429 && attempt < 3 && options?.retryRateLimit !== false) {
        const wait = parseInt(res.headers.get('Retry-After') ?? '5', 10);
        await new Promise(r => setTimeout(r, wait * 1000));
        return this.request<T>(method, url, body, attempt + 1, options);
      }

      if (res.status === 401) {
        throw new HarnessApiError(
          'Invalid or expired API key — run "Harness: Configure API Key".', 401, url
        );
      }

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new HarnessApiError(`HTTP ${res.status}: ${text.slice(0, 200)}`, res.status, url);
      }

      if (options?.allowEmptyBody) {
        const text = await res.text();
        return (text.trim() ? JSON.parse(text) : null) as T;
      }
      return res.json() as Promise<T>;
    } catch (err) {
      clearTimeout(timeoutId);
      if ((err as Error).name === 'AbortError') {
        throw new HarnessApiError(options?.signal ? 'Request cancelled or timed out' : 'Request timeout after 30s', 408, url);
      }
      throw err;
    }
  }
}
