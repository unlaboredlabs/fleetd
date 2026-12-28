// Bun's own `ws`, as far as ./link.ts uses it. It is taken over the global WebSocket for two things: it says what a
// refused dial was answered with (`unexpected-response`), where a 401 means something else than a network that failed,
// and what comes in can be stopped (`pause`), which holds the sender back.
declare module "ws" {
  export default class WebSocket {
    constructor(url: string, options?: { headers?: Record<string, string> });
    readonly readyState: number;
    readonly bufferedAmount: number;
    on(event: "open", listener: () => void): this;
    on(event: "message", listener: (data: Buffer, binary: boolean) => void): this;
    on(event: "pong", listener: () => void): this;
    on(event: "error", listener: (error: Error) => void): this;
    on(event: "close", listener: (code: number) => void): this;
    on(event: "unexpected-response", listener: (request: unknown, answer: { statusCode?: number }) => void): this;
    send(data: Uint8Array): void;
    ping(): void;
    pause(): void;
    resume(): void;
    close(code?: number): void;
    terminate(): void;
  }
}
