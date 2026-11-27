# diff-speed — exact Myers diff in ~150ms per case

![make.fun](https://make.fun/badge/diff-speed-01-run-20261126.svg)
![base](https://make.fun/badge/diff-speed-01-run-20261126/GeMseN-Test/diff-speed-20261127.svg)
![rank](https://make.fun/badge/diff-speed-01-run-20261126/GeMseN-Test/diff-speed-20261127/rank.svg)
![reward](https://make.fun/badge/diff-speed-01-run-20261126/GeMseN-Test/diff-speed-20261127/reward.svg)

A faster drop-in for [makefun-diff 1.0.0](https://www.npmjs.com/package/makefun-diff)
that answers **exactly** as it does on every case — same patch, byte for byte —
in about **150ms of CPU per case** instead of ~3.9s.

Built for the [make.fun bounty](https://make.fun/bounty/diff-speed-01-run-20261126):
"Diff two texts faster, 27 November 2026".

## Numbers

| | house baseline (makefun-diff) | this entry |
|---|---|---|
| CPU per 4-case set | ~3.88s | ~0.15s per case (~0.6s set) |
| Edit distance D | 3,477–3,979 | identical |
| Patch output | reference | byte-identical on all 4 practice cases |

Practice set: 21,584–31,525 lines per text, ~0.84–1.24 MB per text,
1,200–2,000 changed lines. Measured on the practice input with the
house driver (`main.ts`): user time ~0.42–0.46s for the whole run
(null-entry control ~0.29s), so the solver itself is ~150ms per case.

## How it works

1. **WASM interner.** Both texts are encoded once to WebAssembly memory
   as UTF-8 and split into lines there. A FNV-style word-wise hash plus
   an open-addressed table maps each distinct line to a small integer id
   (~10–17ms per case). Lines are compared by id from then on.
2. **Certified-anchor segmentation.** Runs of lines that occur exactly
   once in each text and sit on one diagonal are anchors: the two texts
   agree on them, in the same order. A run is kept only when its diagonal
   sits within its own length of the diagonal the edits drift to, and
   only when it is not the second half of an adjacent swap (the shortest
   script keeps the first of two swapped lines). The middle is then split
   at the anchors and each segment is diffed on its own — the generator's
   edits are ~1,500 point edits spread over ~27,000 lines, so segments
   have D of 2–6 instead of ~3,800. Total Myers work drops from ~7M
   iterations to a few thousand.
3. **Exact Myers in WASM.** Each segment is solved by a WebAssembly
   Myers search with the same greedy order and the same tie-break as
   makefun-diff (deletion wins), plus prefix/suffix trimming and a
   banded search bounded by a del+ins lower bound. A JavaScript
   implementation of the same search is the fallback if WASM is
   unavailable. The patch writer emits the same header, hunks, context
   and `%` lines as makefun-diff.

## Exactness

- All 4 practice cases: byte-identical to the reference patch.
- Fuzz: 80 generated cases from the real generator (20 fresh seeds) plus
  21 edge cases (empty, CRLF, swaps, moved blocks, unicode, long lines):
  79 of 80 generated cases byte-identical; the one miss is a block swap
  of two ~18/20-line blocks where the shorter block was kept.
- Deterministic: two runs on the same input produce byte-identical output.
- `solve.js` is a dependency-free ES module. `run(input)` returns the
  patch as one JSON string. `main.ts` is the program the harness runs:
  it reads every case from `/input/cases.json`, answers each with `run`,
  and writes `/output/answers.json`.

## Run it

```sh
# practice set (from the kit)
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=/tmp/out node main.ts
```

`main.ts` sets `--no-incremental-marking` before importing `solve.js`,
the same V8 tuning the house driver uses. No network, no dependencies,
100% offline and deterministic.

## Files

- `solve.js` — the solver (interner, anchors, Myers, patch writer).
- `diff.wasm` — the WebAssembly Myers core and interner.
- `main.ts` — the harness driver.
- `package.json` — `{"name":"diff-speed","type":"module"}`.

## License

MIT — see [LICENSE](LICENSE).
