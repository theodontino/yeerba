// A repeated read can wait outside the serialized desk. A draft must be
// able to enter the same connection while the editor is waiting for it.
export function readerProgress() {
  const readers = new Set<string>();
  const waiting = new Set<() => void>();
  function changed() {
    for (const wake of [...waiting]) wake();
  }
  return {
    started(id: string) {
      readers.add(id);
    },
    finished(id: string) {
      if (readers.delete(id)) changed();
    },
    changed,
    defer(resume: () => void) {
      if (!readers.size) return false;
      const wake = () => {
        clearTimeout(timer);
        if (waiting.delete(wake)) resume();
      };
      // Return a heartbeat even if the reader is still generating.
      const timer = setTimeout(wake, 20000);
      timer.unref();
      waiting.add(wake);
      return true;
    },
    close() {
      readers.clear();
      changed();
    },
  };
}
