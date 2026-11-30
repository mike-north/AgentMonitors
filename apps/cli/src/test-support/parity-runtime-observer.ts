/** Observe every daemon-facing runtime method without changing its behavior. */

/** One completed runtime call or thrown failure. @internal */
export type IRuntimeCall =
  | { method: string; args: unknown[]; outcome: 'pending' }
  | { method: string; args: unknown[]; outcome: 'returned'; value: unknown }
  | { method: string; args: unknown[]; outcome: 'threw'; error: unknown };

/** Wrap the runtime used by the daemon; internal self-calls retain their original receiver. @internal */
export function observeRuntime<T extends object>(
  target: T,
): { runtime: T; calls: IRuntimeCall[] } {
  const calls: IRuntimeCall[] = [];
  const runtime = new Proxy(target, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property, object);
      if (typeof value !== 'function' || typeof property !== 'string')
        return value;
      return (...args: unknown[]) => {
        const index =
          calls.push({ method: property, args, outcome: 'pending' }) - 1;
        try {
          const result: unknown = Reflect.apply(value, object, args);
          if (result instanceof Promise) {
            return result.then(
              (resolved: unknown) => {
                calls[index] = {
                  method: property,
                  args,
                  outcome: 'returned',
                  value: resolved,
                };
                return resolved;
              },
              (error: unknown) => {
                calls[index] = {
                  method: property,
                  args,
                  outcome: 'threw',
                  error,
                };
                throw error;
              },
            );
          }
          calls[index] = {
            method: property,
            args,
            outcome: 'returned',
            value: result,
          };
          return result;
        } catch (error) {
          calls[index] = { method: property, args, outcome: 'threw', error };
          throw error;
        }
      };
    },
  });
  return { runtime, calls };
}
