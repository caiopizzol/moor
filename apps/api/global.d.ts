type JsonDefault = unknown;
declare global {
  interface Body {
    json(): Promise<JsonDefault>;
  }
  interface Request {
    json(): Promise<JsonDefault>;
  }
}
export {};
