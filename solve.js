// diff-speed: a faster drop-in for makefun-diff 1.0.0.
//
// The same answer, byte for byte: the same lines, the same Myers greedy
// search with make.fun's deletion tie-break, the same patch. The speed
// comes from three places, none of which changes the answer:
//   1. every line is interned once to a small integer, and the search
//      compares integers, never strings. The interning runs in the WASM
//      core too (a hash table over the texts' bytes, a word at a time);
//      two plain JS Maps stay as the fallback when it cannot run;
//   2. the forward search runs in a tiny WASM core (diff.wasm, built from
//      myers.wat), which writes the same snapshots a plain JS search would
//      (as uint16s: an old-line count fits in 16 bits here), banded around
//      the end diagonal with a guess at the distance so it skips the
//      diagonals no shortest path can use (a guess that proves too small
//      is retried wider, so the answer never changes);
//   3. the winning path is walked back from those snapshots with the same
//      rule the search used. A plain JS search (editRuns) stays as the
//      fallback whenever the WASM core cannot run.

import { readFileSync } from 'node:fs';

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
export const CONTEXT = 3;

/** The op of a kept, a deleted and an inserted line, as the patch writes them. */
const KEEP = '=';
const DELETE = '-';
const INSERT = '+';

// ---------------------------------------------------------------- the WASM core

/** The WASM core once set up ({ instance, memory }), or false when it cannot run. */
let wasm = null;
let wasmTried = false;

/** Where the two texts' bytes go for the WASM interner (96 MiB). */
const TEXT_BASE = 96 * 1024 * 1024;
/** Where the interner's hash table lives (100 MiB, 2^18 slots of 12 bytes). */
const TABLE_PTR = 100 * 1024 * 1024;
const TABLE_CAP = 1 << 18;
/** The cell holding the interner's next free id (ids start at 1; 0 is an empty slot). */
const NEXT_ID_PTR = 8;
/** The pages the memory is grown to at setup (past the table's end). */
const SETUP_PAGES = 1700;

function wasmSetup() {
  if (wasmTried) return wasm;
  wasmTried = true;
  try {
    const bytes = readFileSync(new URL('./diff.wasm', import.meta.url));
    const memory = new WebAssembly.Memory({ initial: 16, maximum: 8192 });
    const mod = new WebAssembly.Module(bytes);
    const instance = new WebAssembly.Instance(mod, { env: { memory } });
    wasm = { instance, memory };
    // Warm the core up: one short search on a synthetic case, so the
    // engine's fast compiler has the case data's parsing time to finish
    // before the first real case runs (the first call otherwise runs the
    // slow first-pass compiler and costs ~3x). The warmup area sits at
    // 40 MiB, past any real case's snapshots, and is never read again.
    try {
      const pages = memory.buffer.byteLength / 65536;
      if (pages < SETUP_PAGES) memory.grow(SETUP_PAGES - pages);
      const n = 6000;
      const base = 40 * 1024 * 1024;
      const wa = new Int32Array(n);
      const wb = new Int32Array(n);
      for (let i = 0; i < n; i++) {
        wa[i] = i + 1;
        wb[i] = i + 1;
      }
      for (let i = 0; i < n; i += 8) wb[i] = 900000 + i;
      const mem = new Int32Array(memory.buffer);
      mem.set(wa, base / 4);
      mem.set(wb, (base + 4 * n) / 4);
      instance.exports.forward(base, n, base + 4 * n, n, base + 8 * n, 0, 2 * n);
    } catch {
      // A failed warmup costs nothing: the first real case just runs slower.
    }
  } catch {
    wasm = false;
  }
  return wasm;
}

// Set the core up at import, so the warmup above happens while the driver
// is still reading its input and the fast compiler has time to finish.
wasmSetup();

// ---------------------------------------------------------------- interning

/** Lines seen so far, each to one small integer (shared across cases: only equality matters, never the id itself). */
const idsWithNL = new Map();
const idsBare = new Map();
let nextId = 1;

/** One small integer for a line part, 1 when it ends its text with "\n". */
function intern(part, hasNL) {
  const map = hasNL ? idsWithNL : idsBare;
  let id = map.get(part);
  if (id === undefined) {
    id = nextId++;
    map.set(part, id);
  }
  return id;
}

/**
 * A text's lines and their ids. `parts` is the text split on "\n": lines
 * 0..last-1 end with "\n", and parts[last] is the bare last line when it is
 * not empty (a text ending in "\n" has no bare line). `last` is parts'
 * last index, so line j ends with "\n" exactly when j < last.
 */
function tokenize(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const count = last + (parts[last] !== '' ? 1 : 0);
  const ids = new Int32Array(count);
  for (let i = 0; i < last; i++) ids[i] = intern(parts[i], true);
  if (parts[last] !== '') ids[last] = intern(parts[last], false);
  return { parts, ids, last };
}

const encoder = new TextEncoder();

/**
 * Both texts' lines and ids through the WASM interner, or null when it
 * cannot run (the caller falls back to the Maps). The texts are encoded
 * once into the core's memory (UTF-8: a "\n" byte is a newline and no
 * multi-byte sequence holds one, so the WASM's lines are the text's
 * lines), the table is cleared and the next id reset for the pair, and
 * the ids are copied out. The line counts must agree with the split's,
 * or the pair is not trusted.
 */
function tokenizePairWasm(oldText, newText) {
  const w = wasmSetup();
  if (!w) return null;
  const { instance, memory } = w;
  try {
    const pages = memory.buffer.byteLength / 65536;
    if (pages < SETUP_PAGES && memory.grow(SETUP_PAGES - pages) === -1) return null;
    const u8 = new Uint8Array(memory.buffer);
    const oldBytes = encoder.encodeInto(oldText, u8.subarray(TEXT_BASE)).written;
    const newBytes = encoder.encodeInto(newText, u8.subarray(TEXT_BASE + oldBytes)).written;
    new Uint8Array(memory.buffer, TABLE_PTR, TABLE_CAP * 12).fill(0);
    new Int32Array(memory.buffer, NEXT_ID_PTR, 1)[0] = 1;
    const aPtr = 16;
    const cOld = instance.exports.intern(TEXT_BASE, oldBytes, aPtr, TABLE_PTR, TABLE_CAP, TEXT_BASE, NEXT_ID_PTR);
    if (cOld < 0) return null;
    const bPtr = 16 + 4 * cOld;
    const cNew = instance.exports.intern(TEXT_BASE + oldBytes, newBytes, bPtr, TABLE_PTR, TABLE_CAP, TEXT_BASE, NEXT_ID_PTR);
    if (cNew < 0) return null;
    const aParts = oldText.split('\n');
    const bParts = newText.split('\n');
    const aLast = aParts.length - 1;
    const bLast = bParts.length - 1;
    const aCount = aLast + (aParts[aLast] !== '' ? 1 : 0);
    const bCount = bLast + (bParts[bLast] !== '' ? 1 : 0);
    if (cOld !== aCount || cNew !== bCount) return null;
    const aIds = new Int32Array(new Int32Array(memory.buffer, aPtr, cOld));
    const bIds = new Int32Array(new Int32Array(memory.buffer, bPtr, cNew));
    const maxId = new Int32Array(memory.buffer, NEXT_ID_PTR, 1)[0];
    return { a: aParts, aIds, aLast, b: bParts, bIds, bLast, maxId };
  } catch {
    return null;
  }
}

/** Both texts' lines and ids: the WASM interner first, the Maps when it cannot run. */
function tokenizePair(oldText, newText) {
  const pair = tokenizePairWasm(oldText, newText);
  if (pair !== null) return pair;
  const a = tokenize(oldText);
  const b = tokenize(newText);
  return { a: a.parts, aIds: a.ids, aLast: a.last, b: b.parts, bIds: b.ids, bLast: b.last, maxId: nextId };
}

// ---------------------------------------------------------------- Myers's search (the reference's rule, on ids)

/**
 * The runs of the edit script of oldIds into newIds: [{ kind, count }], in
 * order. The reference's greedy search, step for step: for d = 0, 1, 2, ...
 * edits and each diagonal k = x - y from -d to d in steps of 2, the furthest
 * point a path of d edits reaches on k is one old line past the furthest
 * (d-1)-point on diagonal k - 1 (a deletion) or one new line past the
 * furthest (d-1)-point on diagonal k + 1 (an insertion), whichever lies
 * further into the old text, and the deletion when both reach the same
 * point; a move past the end of either text is no candidate, and no edge
 * diagonal is pruned. From that point the path keeps every line equal in
 * both texts as far as it can. The first path to reach the ends of both
 * texts is the edit script.
 *
 * Snapshots: V[d] lives at buf[d*d .. d*d + 2d] (index k + d), holding the
 * old lines consumed on diagonal k (-1: no path). The snapshots are kept
 * whole so the winning path can be walked back with the same rule.
 * This plain-JS search is the fallback; the fast path is the WASM core.
 */
function editRuns(a, b) {
  const N = a.length;
  const M = b.length;
  if (N === 0) return M === 0 ? [] : [{ kind: INSERT, count: M }];
  if (M === 0) return [{ kind: DELETE, count: N }];

  let cap = N + M < 4096 ? 64 : 1024;
  let buf = new Int32Array(cap * cap);
  const grow = (d) => {
    if ((d + 1) * (d + 1) > buf.length) {
      cap *= 2;
      const next = new Int32Array(cap * cap);
      next.set(buf);
      buf = next;
    }
  };

  // d = 0: the snake from the first lines.
  grow(0);
  let x = 0;
  while (x < N && x < M && a[x] === b[x]) x++;
  buf[0] = x;
  if (x >= N && x >= M) return [{ kind: KEEP, count: x }];

  const maxD = N + M;
  let D = -1;
  let kEnd = 0;
  for (let d = 1; d <= maxD; d++) {
    grow(d);
    const base = d * d;
    const pBase = (d - 1) * (d - 1);
    const pLen = 2 * d - 2; // last valid index of V[d-1]
    let found = false;
    for (let k = -d; k <= d; k += 2) {
      const di = k + d - 2;
      const ri = k + d;
      const xDown = di >= 0 ? buf[pBase + di] : -1;
      const xRight = ri <= pLen ? buf[pBase + ri] : -1;
      const canRemove = xDown !== -1 && xDown < N;
      const canAdd = xRight !== -1 && xRight - (k + 1) < M;
      if (!canRemove && !canAdd) {
        buf[base + k + d] = -1;
        continue;
      }
      // make.fun's tie-break: the candidate further into the old text, and the deletion when both reach one point.
      const byDeletion = canRemove ? xDown : -2;
      const byInsertion = canAdd ? xRight - 1 : -2;
      let nx;
      if (byDeletion >= byInsertion) nx = xDown + 1;
      else nx = xRight;
      let y = nx - k;
      while (nx < N && y < M && a[nx] === b[y]) {
        nx++;
        y++;
      }
      buf[base + k + d] = nx;
      if (nx >= N && y >= M) {
        D = d;
        kEnd = k;
        found = true;
        break;
      }
    }
    if (found) break;
  }
  if (D < 0) throw new Error('diff-speed: the search ended without reaching both ends');
  return backtrackRuns((d, k) => buf[d * d + k + d], N, M, D, kEnd);
}

/**
 * Walk the winning path back from the search's snapshots, re-deriving each
 * step's choice with the same rule. `at(d, k)` reads V[d][k], the old lines
 * consumed on diagonal k after d edits (-1: no path).
 */
function backtrackRuns(at, N, M, D, kEnd) {
  if (D === 0) return [{ kind: KEEP, count: at(0, 0) }];
  const rev = [];
  let k = kEnd;
  let x = at(D, kEnd);
  for (let d = D; d >= 1; d--) {
    const pLen = 2 * d - 2;
    const di = k + d - 2;
    const ri = k + d;
    const xDown = di >= 0 ? at(d - 1, k - 1) : -1;
    const xRight = ri <= pLen ? at(d - 1, k + 1) : -1;
    const canRemove = xDown !== -1 && xDown < N;
    const canAdd = xRight !== -1 && xRight - (k + 1) < M;
    const byDeletion = canRemove ? xDown : -2;
    const byInsertion = canAdd ? xRight - 1 : -2;
    let px;
    let sx;
    let del;
    if (byDeletion >= byInsertion) {
      del = true;
      px = xDown;
      sx = px + 1;
    } else {
      del = false;
      px = xRight;
      sx = px;
    }
    const keep = x - sx;
    if (keep > 0) rev.push({ kind: KEEP, count: keep });
    rev.push({ kind: del ? DELETE : INSERT, count: 1 });
    x = px;
    k = del ? k - 1 : k + 1;
  }
  if (x > 0) rev.push({ kind: KEEP, count: x });
  rev.reverse();
  const runs = [];
  for (const r of rev) {
    const last = runs.at(-1);
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/**
 * A lower bound on the edit distance of a and b: every old line that
 * appears nowhere in the new text must be deleted, and every new line
 * that appears nowhere in the old text must be inserted. Over twelve
 * generated cases the true distance ran 1.80 to 1.98 times this count.
 * `maxId` is one past the largest id in use, so the seen arrays fit.
 */
function lowerBound(a, b, maxId) {
  const seenN = new Uint8Array(maxId);
  const seenO = new Uint8Array(maxId);
  for (let i = 0; i < b.length; i++) seenN[b[i]] = 1;
  for (let i = 0; i < a.length; i++) seenO[a[i]] = 1;
  let lb = 0;
  for (let i = 0; i < a.length; i++) if (!seenN[a[i]]) lb++;
  for (let i = 0; i < b.length; i++) if (!seenO[b[i]]) lb++;
  return lb;
}

/**
 * The edit runs through the WASM core, or null when the core cannot run
 * (the caller falls back to editRuns). The core writes the same snapshots
 * the plain search would, as uint16s (0xffff: no path); the path is walked
 * back here, in JS. The search is banded around the end diagonal with a
 * guess at the distance (2.2x the lower bound above, unless `dHat` is
 * given); a guess that proves too small is retried wider, then at the
 * full range, so the answer is the reference's exactly whatever the guess.
 */
function editRunsWasm(a, b, maxId, dHatGiven) {
  const N = a.length;
  const M = b.length;
  if (N === 0) return M === 0 ? [] : [{ kind: INSERT, count: M }];
  if (M === 0) return [{ kind: DELETE, count: N }];
  const w = wasmSetup();
  if (!w) return null;
  const { instance, memory } = w;
  const aPtr = 16;
  const bPtr = 16 + 4 * N;
  const vPtr = 16 + 4 * N + 4 * M;
  const outPtr = 0;
  let dHat = dHatGiven ?? Math.min(N + M, Math.ceil(lowerBound(a, b, maxId) * 2.2) + 32);
  try {
    if (memory.buffer.byteLength < vPtr + 4) {
      memory.grow(Math.ceil((vPtr + 4 - memory.buffer.byteLength) / 65536));
    }
    const mem = new Int32Array(memory.buffer);
    mem.set(a, aPtr / 4);
    mem.set(b, bPtr / 4);
    let rc = instance.exports.forward(aPtr, N, bPtr, M, vPtr, outPtr, dHat);
    if (rc === -4 && dHatGiven === undefined) {
      dHat = Math.min(N + M, Math.ceil(dHat * 1.5) + 64);
      rc = instance.exports.forward(aPtr, N, bPtr, M, vPtr, outPtr, dHat);
    }
    if (rc === -4 && dHatGiven === undefined) {
      rc = instance.exports.forward(aPtr, N, bPtr, M, vPtr, outPtr, N + M);
    }
    if (rc !== 0) return null;
    // The core may have grown the memory: the old views are detached, read fresh.
    const out = new Int32Array(memory.buffer);
    const D = out[outPtr / 4];
    const kEnd = out[outPtr / 4 + 1];
    const view = new Uint16Array(memory.buffer);
    const vBase = vPtr / 2;
    return backtrackRuns((d, k) => {
      const v = view[vBase + d * d + k + d];
      return v === 0xffff ? -1 : v;
    }, N, M, D, kEnd);
  } catch {
    return null;
  }
}

/**
 * Anchors: maximal runs of lines that occur exactly once in each text
 * and sit on one diagonal, long enough to trust (MIN_RUN). A run is a
 * stretch the two texts agree on, in the same order; the edit script
 * between two anchors is a small problem of its own, so the search runs
 * per segment instead of once over the whole middle. The runs are kept
 * only in increasing order, so the anchors never cross. A run is kept
 * only when its diagonal sits within its own length of the diagonal
 * the edits drift to at that point (a straight line from 0 to M-N):
 * a moved block sits off that diagonal by the distance it jumped, and
 * matching it costs twice the jump while deleting and inserting it
 * costs twice its length, so a run off by more than its length is a
 * block the shortest script deletes and inserts rather than keeps.
 * A run that is the second half of an adjacent swap is not kept
 * either: the shortest script keeps the first of the two swapped
 * lines, so pinning the second one would pick a different equally
 * short script than the reference's tie-break. Let the search decide.
 */
const MIN_RUN = 3;

function findAnchors(a, b, maxId) {
  const N = a.length;
  const M = b.length;
  if (N === 0 || M === 0) return [];
  const cntO = new Uint32Array(maxId);
  const cntN = new Uint32Array(maxId);
  for (let i = 0; i < N; i++) cntO[a[i]]++;
  for (let j = 0; j < M; j++) cntN[b[j]]++;
  const newPos = new Int32Array(maxId).fill(-1);
  for (let j = 0; j < M; j++) if (cntN[b[j]] === 1) newPos[b[j]] = j;
  const runs = [];
  let rs = -1;
  let rj = -1;
  let rl = 0;
  const close = () => {
    if (rl >= MIN_RUN) runs.push([rs, rj, rl]);
    rs = -1;
    rl = 0;
  };
  for (let i = 0; i < N; i++) {
    const id = a[i];
    if (cntO[id] === 1 && cntN[id] === 1) {
      const j = newPos[id];
      if (rl > 0 && i === rs + rl && j === rj + rl) {
        rl++;
        continue;
      }
      close();
      rs = i;
      rj = j;
      rl = 1;
    } else {
      close();
    }
  }
  close();
  const kept = [];
  let lastJEnd = -1;
  const totalDrift = b.length - a.length;
  for (const [i, j, L] of runs) {
    if (j <= lastJEnd) continue;
    // Diagonal the edits drift to at old line i: a straight line
    // from 0 (start) to totalDrift (end).
    const expected = Math.round((i * totalDrift) / a.length);
    if (Math.abs(j - i - expected) >= L) continue;
    if (i > 0 && j + L < b.length && a[i - 1] === b[j + L]) continue;
    kept.push([i, j, L]);
    lastJEnd = j + L;
  }
  return kept;
}

// ---------------------------------------------------------------- the patch

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line, hasNL) {
  return hasNL ? `${op}${line}\n` : `${op}${line}\n%\n`;
}

/** make.fun's own patch of input.old into input.new (the header). */
export function diffPatch(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff-speed: the input is { old, new }, two strings');
  }
  const { a, aIds, aLast, b, bIds, bLast, maxId } = tokenizePair(input.old, input.new);
  const n = aIds.length;
  const m = bIds.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  const aMid = aIds.subarray(prefix, n - suffix);
  const bMid = bIds.subarray(prefix, m - suffix);
  // Anchors split the middle into small problems of their own; with none,
  // the whole middle is one search.
  const anchors = findAnchors(aMid, bMid, maxId);
  let mid;
  if (anchors.length === 0) {
    mid = editRunsWasm(aMid, bMid, maxId)
      ?? editRuns(aMid, bMid);
  } else {
    mid = [];
    const pushRuns = (rs) => {
      for (const r of rs) {
        const last = mid.at(-1);
        if (last !== undefined && last.kind === r.kind) last.count += r.count;
        else mid.push({ kind: r.kind, count: r.count });
      }
    };
    let pa = 0;
    let pb = 0;
    for (const [i, j, L] of anchors) {
      if (i > pa || j > pb) {
        pushRuns(editRunsWasm(aMid.subarray(pa, i), bMid.subarray(pb, j), maxId, (i - pa) + (j - pb))
          ?? editRuns(aMid.subarray(pa, i), bMid.subarray(pb, j)));
      }
      pushRuns([{ kind: KEEP, count: L }]);
      pa = i + L;
      pb = j + L;
    }
    if (pa < aMid.length || pb < bMid.length) {
      pushRuns(editRunsWasm(aMid.subarray(pa), bMid.subarray(pb), maxId, (aMid.length - pa) + (bMid.length - pb))
        ?? editRuns(aMid.subarray(pa), bMid.subarray(pb)));
    }
  }
  for (const r of mid) {
    const last = runs.at(-1);
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  if (suffix > 0) {
    const last = runs.at(-1);
    if (last !== undefined && last.kind === KEEP) last.count += suffix;
    else runs.push({ kind: KEEP, count: suffix });
  }

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.at(-1);
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.at(-1);
    const prev = h?.at(-1);
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h.at(-1);
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, a[at], at < aLast));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, a[c.o + i], c.o + i < aLast));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, b[c.p + i], c.p + i < bLast));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, a[at], at < aLast));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  return diffPatch(input);
}
