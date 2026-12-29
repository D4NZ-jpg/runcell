/**
 * A first-in, first-out queue for stream backlogs. `Array.prototype.shift`
 * can move every item still waiting, so emptying a long backlog with it takes
 * quadratic time and blocks the process. Here each item moves once, and a
 * dequeued item is no longer referenced.
 */
export class FifoQueue<T> {
  private incoming: T[] = [];
  /** Oldest item last, so that `pop` takes it. */
  private outgoing: T[] = [];

  enqueue(item: T): void {
    this.incoming.push(item);
  }

  /** Take the oldest item, or `undefined` when the queue is empty. */
  dequeue(): T | undefined {
    if (this.outgoing.length === 0) {
      const emptied = this.outgoing;
      this.outgoing = this.incoming.reverse();
      this.incoming = emptied;
    }
    return this.outgoing.pop();
  }
}
