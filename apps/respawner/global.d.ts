type JsonDefault = ReturnType<typeof JSON.parse>;
declare global {
  interface Body {
    json(): Promise<JsonDefault>;
    json<T>(): Promise<T>;
  }
}
export {};
