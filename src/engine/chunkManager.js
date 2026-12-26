/**
 * ChunkManager: Macro-segment partitioning + dynamic work-stealing scheduler.
 *
 * Starts with `initialSegments` large contiguous byte ranges (minimizing HTTP
 * request count so strict CDNs / Nginx rate-limiters don't return HTTP 429),
 * then dynamically splits the largest remaining in-flight range whenever a
 * worker finishes early or adaptive concurrency scales up.
 */

const MIN_STEAL_BYTES = 1024 * 1024; // Only split if at least 2 MB remains (1 MB each side)

export class ChunkManager {
  /**
   * @param {number} totalSize
   * @param {Array<{id:number, start:number, end:number, downloaded:number, state:string}>} [restoredChunks]
   * @param {number} [initialSegments]
   */
  constructor(totalSize, restoredChunks = null, initialSegments = 4) {
    this.totalSize = totalSize;
    this.nextId = 1;

    if (restoredChunks && restoredChunks.length > 0) {
      this.chunks = restoredChunks.map((c) => ({
        id: c.id,
        start: c.start,
        end: c.end,
        downloaded: c.downloaded || 0,
        state: c.state === 'done' || (c.start + (c.downloaded || 0) > c.end) ? 'done' : 'pending',
        workerId: null,
      }));
      this.nextId = Math.max(...this.chunks.map((c) => c.id), 0) + 1;
    } else {
      this.chunks = this._createInitialSegments(totalSize, initialSegments);
    }
  }

  _createInitialSegments(totalSize, initialSegments) {
    if (totalSize <= 0) return [];

    // Avoid over-splitting small files (< 2 MB uses 1 segment)
    const count = totalSize < 2 * 1024 * 1024
      ? 1
      : Math.max(1, Math.min(initialSegments, Math.floor(totalSize / (1024 * 1024))));

    const baseSize = Math.floor(totalSize / count);
    const chunks = [];
    let start = 0;

    for (let i = 0; i < count; i++) {
      const end = i === count - 1 ? totalSize - 1 : start + baseSize - 1;
      chunks.push({
        id: this.nextId++,
        start,
        end,
        downloaded: 0,
        state: 'pending', // 'pending' | 'active' | 'done'
        workerId: null,
      });
      start = end + 1;
    }
    return chunks;
  }

  /**
   * Merge adjacent untouched pending chunks to reduce HTTP request count
   * when a server rate-limits (HTTP 429/503).
   */
  coalescePending() {
    if (this.chunks.length < 2) return;
    const merged = [];
    for (const c of this.chunks) {
      const prev = merged[merged.length - 1];
      if (
        prev &&
        prev.state === 'pending' &&
        c.state === 'pending' &&
        c.downloaded === 0 &&
        prev.end + 1 === c.start
      ) {
        prev.end = c.end;
      } else {
        merged.push(c);
      }
    }
    this.chunks = merged;
  }

  /**
   * Claim the next pending segment, or dynamically steal half of the largest
   * remaining active segment to eliminate the "slow tail" bottleneck.
   */
  claimChunk(workerId) {
    // 1. Prefer pending segments in sequential order
    const pending = this.chunks.find((c) => c.state === 'pending');
    if (pending) {
      pending.state = 'active';
      pending.workerId = workerId;
      return pending;
    }

    // 2. Dynamic work-stealing: split largest remaining active segment in half
    let bestCandidate = null;
    let maxRemaining = 0;

    for (const c of this.chunks) {
      if (c.state !== 'active') continue;
      const currentPos = c.start + c.downloaded;
      const remaining = c.end - currentPos + 1;
      if (remaining > maxRemaining) {
        maxRemaining = remaining;
        bestCandidate = c;
      }
    }

    if (bestCandidate && maxRemaining >= MIN_STEAL_BYTES * 2) {
      const currentPos = bestCandidate.start + bestCandidate.downloaded;
      const half = Math.floor(maxRemaining / 2);
      const oldEnd = bestCandidate.end;
      const newEndForVictim = currentPos + half - 1;

      if (newEndForVictim >= currentPos && newEndForVictim < oldEnd) {
        bestCandidate.end = newEndForVictim;

        const stolen = {
          id: this.nextId++,
          start: newEndForVictim + 1,
          end: oldEnd,
          downloaded: 0,
          state: 'active',
          workerId,
        };

        const idx = this.chunks.indexOf(bestCandidate);
        this.chunks.splice(idx + 1, 0, stolen);
        return stolen;
      }
    }

    return null;
  }

  releaseChunk(chunk) {
    if (!chunk) return;
    const expectedLen = chunk.end - chunk.start + 1;
    if (chunk.downloaded >= expectedLen) {
      chunk.downloaded = expectedLen;
      chunk.state = 'done';
    } else {
      chunk.state = 'pending';
    }
    chunk.workerId = null;
  }

  markDone(chunk) {
    if (!chunk) return;
    chunk.downloaded = chunk.end - chunk.start + 1;
    chunk.state = 'done';
    chunk.workerId = null;
  }

  getDownloadedBytes() {
    let total = 0;
    for (const c of this.chunks) {
      total += c.downloaded;
    }
    return total;
  }

  isComplete() {
    if (this.chunks.length === 0) return false;
    return this.chunks.every((c) => c.state === 'done');
  }

  hasPendingOrStealable() {
    if (this.chunks.some((c) => c.state === 'pending')) return true;
    for (const c of this.chunks) {
      if (c.state === 'active') {
        const remaining = c.end - (c.start + c.downloaded) + 1;
        if (remaining >= MIN_STEAL_BYTES * 2) return true;
      }
    }
    return false;
  }

  serialize() {
    return this.chunks.map((c) => ({
      id: c.id,
      start: c.start,
      end: c.end,
      downloaded: c.downloaded,
      state: c.state === 'done' ? 'done' : 'pending',
    }));
  }

  /**
   * Downsample chunk states into a compact visual segment map (64 buckets)
   * for the real-time UI.
   */
  getSegmentMap(buckets = 64) {
    if (this.totalSize <= 0 || this.chunks.length === 0) {
      return new Array(buckets).fill(0);
    }
    const map = new Array(buckets).fill(0);
    const bucketSize = this.totalSize / buckets;

    for (const c of this.chunks) {
      const doneEnd = c.start + c.downloaded;
      const startBucket = Math.floor(c.start / bucketSize);
      const doneBucket = Math.min(buckets - 1, Math.floor((doneEnd - 1) / bucketSize));
      const endBucket = Math.min(buckets - 1, Math.floor(c.end / bucketSize));

      if (c.downloaded > 0) {
        for (let b = startBucket; b <= doneBucket; b++) {
          map[b] = 2;
        }
      }
      if (c.state === 'active') {
        const activeBucket = Math.min(buckets - 1, Math.floor(doneEnd / bucketSize));
        if (activeBucket >= 0 && activeBucket < buckets && doneEnd <= c.end) {
          map[activeBucket] = 1;
        }
      }
      if (c.state === 'done') {
        for (let b = startBucket; b <= endBucket; b++) {
          map[b] = 2;
        }
      }
    }
    return map;
  }
}
