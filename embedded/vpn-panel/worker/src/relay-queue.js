// Serializes WebSocket messages while bounding retained inbound bytes per relay.
export function createBoundedSerialQueue(handler, maxBytes, onOverflow = () => {}) {
  const limit = Math.max(1, Math.min(16 * 1024 * 1024, Math.floor(Number(maxBytes) || 1024 * 1024)));
  let tail = Promise.resolve();
  let pendingBytes = 0;
  let closed = false;

  return {
    get pendingBytes() { return pendingBytes; },
    close() { closed = true; },
    enqueue(value) {
      if (closed) return Promise.resolve(false);
      const size = Number(value?.byteLength) || 0;
      if (size < 0 || size > limit || pendingBytes + size > limit) {
        closed = true;
        return Promise.resolve().then(onOverflow).then(() => false);
      }
      pendingBytes += size;
      const task = tail.then(() => closed ? false : handler(value));
      tail = task.catch(() => {}).finally(() => {
        pendingBytes = Math.max(0, pendingBytes - size);
      });
      return task;
    },
  };
}
