# Notes: scorebinarypredictions

Computes thresholded binary confusion-matrix counts, four-decimal-place classification metrics (`accuracy`, `precision`, `recall`, `f1`, `positiveRate`), and class-imbalance warnings from labels and scores.

## Design decisions

1. **Pointer field for `ImbalanceRatio`**: When either class has zero examples, TypeScript returns `Infinity`, which `JSON.stringify` serializes as `null`; using `*float64` lets Go emit JSON `null` while keeping the raw `math.Inf(1)` value for the `imbalanceWarning` comparison.
2. **Matching JavaScript `Math.round` semantics**: `round4` uses `math.Floor(n*10000+0.5) / 10000` instead of `math.Round` so halfway values round toward positive infinity just like JavaScript.
3. **Explicit error values and checked counts**: Every invalid input condition (`ErrEmptyInput`, `ErrLengthMismatch`, `ErrInvalidThreshold`, `ErrMalformedInput`) and `int64` counter overflow (`ErrOverflow`) returns a typed error instead of panicking.

## Interviewer questions

1. Q: Why is `imbalanceRatio` serialized as `null` when all labels belong to one class?
   A: In the original TypeScript code, single-class inputs set `imbalanceRatio` to `Infinity`, and JSON cannot represent `Infinity`, so `JSON.stringify` turns it into `null` while `imbalanceWarning` still evaluates `Infinity >= maxImbalanceRatio` as `true`.
2. Q: How does `scoreBinaryPredictions` avoid divide-by-zero errors when no positives are predicted?
   A: Precision defaults to `0` when `tp + fp == 0`, recall defaults to `0` when `tp + fn == 0`, and F1 defaults to `0` when `precision + recall == 0`.
3. Q: Why check `math.IsNaN` and `math.IsInf` on both `threshold` and every score?
   A: In IEEE-754 floating point, `NaN < 0` and `NaN > 1` are both `false`, so checking finiteness explicitly prevents `NaN` from slipping past range guards.
