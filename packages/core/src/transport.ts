import { EngineError } from "./errors.ts";

/**
 * The only channel between recipe code and the outside world.
 *
 * In M0 recipes run in the engine's own process, but every context call still goes through this
 * interface and exchanges only serializable values. Moving recipes into a sandbox process (M1) is
 * then a matter of putting an IPC channel behind the same interface.
 */
export interface ContextTransport {
  call(method: string, args: unknown[]): Promise<unknown>;
}

export type TransportMode = "direct" | "loopback";

/** Exactly what would survive a process boundary. */
export function roundTrip<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

/**
 * Wrap a transport so that every argument, result and error is serialized and parsed again, as it
 * would be across a process boundary. Used to prove recipes do not depend on shared memory.
 */
export function loopbackTransport(inner: ContextTransport): ContextTransport {
  return {
    async call(method, args) {
      try {
        return roundTrip(await inner.call(method, roundTrip(args)));
      } catch (error) {
        const { name, message } = roundTrip({
          name: error instanceof Error ? error.name : "Error",
          message: error instanceof Error ? error.message : String(error),
        });
        throw new EngineError(name, message);
      }
    },
  };
}
