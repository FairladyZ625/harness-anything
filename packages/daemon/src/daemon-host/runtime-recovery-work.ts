import { AsyncLocalStorage } from "node:async_hooks";
import type { RuntimeBinding } from "./runtime-spawn-types.ts";

/**
 * Recovery and background watchers own external work; only prepared mutations enter the
 * repository writer. A `write` runs inline ONLY while executing inside an active write-queue
 * turn; any caller outside a live write turn (recovery or background loop) is serialized through
 * `enqueue`.
 */
export function makeRuntimeRecoveryWork(
  enqueue: <T>(work: () => T | Promise<T>, binding: RuntimeBinding) => Promise<T>,
) {
  const recovering = new AsyncLocalStorage<boolean>();
  const writeTurn = new AsyncLocalStorage<() => boolean>();
  const enterWriteTurn = <T>(work: () => T, active: () => boolean = () => true): T => writeTurn.run(active, work);
  const inLiveWriteTurn = (): boolean => writeTurn.getStore()?.() === true;
  return {
    run: <T>(work: () => T): T => recovering.run(true, work),
    queued: <T>(work: () => T): T => recovering.exit(() => writeTurn.exit(work)),
    enterWriteTurn,
    write: <T>(work: () => T | Promise<T>, binding: RuntimeBinding): Promise<T> =>
      inLiveWriteTurn()
        ? Promise.resolve().then(work)
        : enqueue(() => {
            let active = true;
            return Promise.resolve()
              .then(() =>
                enterWriteTurn(
                  () => recovering.exit(work),
                  () => active,
                ),
              )
              .finally(() => {
                active = false;
              });
          }, binding),
  };
}
