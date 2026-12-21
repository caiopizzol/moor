type State =
  | { phase: "header"; have: number; bytes: Uint8Array }
  | { phase: "payload"; type: number; remaining: number };

export type FrameCallbacks = {
  onStdout: (b: Uint8Array) => void;
  onStderr: (b: Uint8Array) => void;
};

export function createFrameParser(cb: FrameCallbacks): (chunk: Uint8Array) => void {
  let state: State = { phase: "header", have: 0, bytes: new Uint8Array(8) };

  return function pump(chunk: Uint8Array): void {
    let i = 0;
    while (i < chunk.length) {
      if (state.phase === "header") {
        const need = 8 - state.have;
        const take = Math.min(need, chunk.length - i);
        state.bytes.set(chunk.subarray(i, i + take), state.have);
        state.have += take;
        i += take;
        if (state.have === 8) {
          const header = new DataView(state.bytes.buffer);
          const type = header.getUint8(0);
          const size = header.getUint32(4);
          state = { phase: "payload", type, remaining: size };
        }
      } else {
        const take = Math.min(state.remaining, chunk.length - i);
        if (take > 0) {
          const slice = chunk.subarray(i, i + take);
          if (state.type === 1) cb.onStdout(slice);
          else if (state.type === 2) cb.onStderr(slice);
        }
        i += take;
        state.remaining -= take;
        if (state.remaining === 0) {
          state = { phase: "header", have: 0, bytes: new Uint8Array(8) };
        }
      }
    }
  };
}
