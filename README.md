[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127/)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/faaatopoa-byte/makefun-png-squeeze/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127/)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/faaatopoa-byte/makefun-png-squeeze/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127/)

# PNG Squeeze

Rewrites each 1280×720 RGBA screenshot as the smallest lossless PNG it can, for make.fun's
[Squeeze screenshots into the smallest PNG](https://make.fun/bounty/png-squeeze-01-run-20261127)
bounty ($100, 50 paid places).

`main.ts` (Node 22, built-ins only, no installs) answers a whole set of 8 instances in one
run: it reads `/input/<id>/image.png` and writes `/output/<id>/image.png`, creating the
directory itself. Deterministic — fixed work per image, no clock, no randomness, no network.

How it squeezes, per image:

- **Form:** palette (by count, by luminance) when the image holds at most 256 colours; grey
  or grey+alpha when every pixel is grey; RGB or RGBA otherwise; a tRNS key instead of an
  alpha channel when the image has a single transparent value.
- **Filters:** every row unfiltered, or one fixed filter, or each row its own by the
  minimum-sum heuristic, the fewest-distinct-pairs heuristic, or brute force (each of the
  five filters compressed by zlib level 4 after the 32 KiB written before it, smallest kept).
  Fixed choices matter: on some images no filtering at all beats every adaptive choice.
- **Deflate:** every candidate is screened with one zlib level-6 run; the best two are
  re-compressed at level 9 (memLevel 8 and 9, default and filtered strategies); the
  smallest file wins.

Practice-set result (kit's own grader, `grade-local --driver process`): **score 705,542**
against the house baseline's 420,399 — 8 of 8 instances answered, every pixel
decode-identical to its screenshot. Whole set runs in ~20 s of the 60 s wall.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

(The `practice/` set lives in the contest kit, not in this repository.)
