import type { IncomingMessage, ServerResponse } from 'node:http';

export interface ApiRequest extends IncomingMessage {
  body: unknown;
  query: Record<string, string | string[]>;
  headers: Record<string, string | undefined>;
  method?: string;
}

export interface ApiResponse extends ServerResponse {
  status: (statusCode: number) => ApiResponse;
  json: (data: unknown) => ApiResponse;
  setHeader: (name: string, value: string | number | readonly string[]) => this;
}

export function cors(res: ApiResponse, methods = 'GET, POST, OPTIONS'): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

export function bodyOf(req: ApiRequest): Record<string, unknown> {
  if (typeof req.body === 'string') {
    try {
      const parsed = JSON.parse(req.body);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
}

export function queryParam(req: ApiRequest, name: string): string | undefined {
  const v = req.query?.[name];
  return Array.isArray(v) ? v[0] : v;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
