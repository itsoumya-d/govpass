// Runs the original `scoreBinaryPredictions` of this repo and writes fixtures/scorebinarypredictions.json.
// The Go core in go/scorebinarypredictions must give the same answer for every case.
import { mkdirSync, writeFileSync } from "node:fs";
import * as original from "../lib/ml-experiment-evaluator.ts";

const scoreBinaryPredictions = original.scoreBinaryPredictions ?? original.default?.scoreBinaryPredictions;

// Each case: ["short_name", [first argument, second argument, ...]].
const CASES = [
  ["balanced_perfect", [[1, 0, 1, 0], [0.9, 0.1, 0.8, 0.2], 0.5, 5]],
  ["mixed_errors", [[1, 1, 0, 0, 1, 0], [0.8, 0.3, 0.7, 0.2, 0.6, 0.4], 0.5, 5]],
  ["custom_threshold_high", [[1, 1, 0, 0, 1], [0.9, 0.7, 0.8, 0.2, 0.6], 0.75, 5]],
  ["custom_threshold_low", [[1, 0, 0, 1, 0], [0.3, 0.35, 0.1, 0.8, 0.25], 0.3, 5]],
  ["imbalanced_triggers_warning", [[1, 0, 0, 0, 0, 0, 0], [0.9, 0.1, 0.2, 0.3, 0.1, 0.2, 0.1], 0.5, 5]],
  ["imbalanced_below_warning", [[1, 0, 0, 0, 0], [0.8, 0.1, 0.2, 0.1, 0.3], 0.5, 5]],
  ["empty_labels", [[], [], 0.5, 5]],
  ["zero_threshold_all_positive", [[1, 0, 1, 0], [0, 0, 0, 0], 0, 5]],
  ["limit_threshold_one_exact", [[1, 0, 1, 0], [1, 0.99, 0.5, 0], 1, 5]],
  ["limit_all_same_class_infinity_ratio", [[1, 1, 1], [0.8, 0.2, 0.9], 0.5, 5]],
  ["negative_threshold_invalid", [[1, 0], [0.5, 0.5], -0.1, 5]],
  ["duplicate_scores_boundary_precision", [[1, 0, 1, 0, 1, 0], [0.5, 0.5, 0.5, 0.5, 0.5, 0.5], 0.5, 1]],
  ["invalid_length_mismatch", [[1, 0, 1], [0.8, 0.2], 0.5, 5]],
  ["invalid_non_binary_label", [[1, 2, 0], [0.8, 0.5, 0.1], 0.5, 5]],
  ["invalid_score_above_one", [[1, 0], [1.2, 0.2], 0.5, 5]],
  ["invalid_negative_score", [[1, 0], [-0.01, 0.2], 0.5, 5]],
];

// Calls the original function with the arguments of one case.
function call(args) {
  return scoreBinaryPredictions(...args);
}

const cases = CASES.map(([name, args]) => {
  const given = JSON.parse(JSON.stringify(args));
  try {
    return { name, args: given, expected: call(args) ?? null };
  } catch (error) {
    return { name, args: given, error: error.name };
  }
});
const data = { unit: "scorebinarypredictions", source: "lib/ml-experiment-evaluator.ts:scoreBinaryPredictions", cases };
mkdirSync(new URL("../fixtures/", import.meta.url), { recursive: true });
writeFileSync(new URL("../fixtures/scorebinarypredictions.json", import.meta.url), JSON.stringify(data, null, 2) + "\n");
process.stdout.write(`${cases.length} cases written to fixtures/scorebinarypredictions.json\n`);
