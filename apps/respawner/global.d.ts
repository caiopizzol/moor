type JsonDefault = unknown;
declare global {
  interface Body {
    json(): Promise<JsonDefault>;
    json<T = unknown>(): Promise<T>;
  }
  interface Request {
    json<T = unknown>(): Promise<T>;
  }
}
export {};
