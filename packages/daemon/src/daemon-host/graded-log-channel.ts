/** Lossy bound for request, connection, and lifecycle lines. Overflow increments `dropped`. */
export function createOperationalLogRing(input?: { readonly cap?: number }) {
  const cap = input?.cap ?? 4096;
  let inflight = 0;
  let dropped = 0;
  return {
    tryAdmit(): boolean {
      if (inflight >= cap) {
        dropped += 1;
        return false;
      }
      inflight += 1;
      return true;
    },
    release(): void {
      if (inflight > 0) inflight -= 1;
    },
    get dropped(): number {
      return dropped;
    },
    get inflight(): number {
      return inflight;
    },
  };
}

/**
 * Lossless bound for agent execution transcripts. `tryPush` returns false when the pipe is full
 * and the caller must keep the unread line. `dropped` stays zero.
 */
export function createDurableEvidencePipe<T>(input?: { readonly cap?: number }) {
  const cap = input?.cap ?? 8192;
  const queue: T[] = [];
  return {
    tryPush(item: T): boolean {
      if (queue.length >= cap) return false;
      queue.push(item);
      return true;
    },
    ack(): void {
      queue.shift();
    },
    snapshot(): readonly T[] {
      return queue.slice();
    },
    free(): number {
      return cap - queue.length;
    },
    get dropped(): number {
      return 0;
    },
    get size(): number {
      return queue.length;
    },
  };
}
