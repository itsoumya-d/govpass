// Package scorebinarypredictions computes thresholded binary classification metrics and class-imbalance warnings. The Go version of `scoreBinaryPredictions` in `lib/ml-experiment-evaluator.ts`.
package scorebinarypredictions

import (
	"errors"
	"math"
)

// ErrEmptyInput reports an empty labels slice.
var ErrEmptyInput = errors.New("labels and scores cannot be empty")

// ErrLengthMismatch reports mismatched labels and scores lengths.
var ErrLengthMismatch = errors.New("labels and scores must have the same length")

// ErrInvalidThreshold reports a non-finite threshold or a value outside [0, 1].
var ErrInvalidThreshold = errors.New("threshold must be within [0, 1]")

// ErrMalformedInput reports a non-binary label or a score outside [0, 1].
var ErrMalformedInput = errors.New("labels must be 0 or 1 and scores must be within [0, 1]")

// ErrOverflow reports an integer overflow while accumulating counts.
var ErrOverflow = errors.New("integer overflow")

// BinaryMetrics holds confusion-matrix counts, classification metrics, and imbalance checks.
type BinaryMetrics struct {
	// Total is the number of evaluated examples.
	Total int64 `json:"total"`
	// TP is the true-positive count.
	TP int64 `json:"tp"`
	// FP is the false-positive count.
	FP int64 `json:"fp"`
	// TN is the true-negative count.
	TN int64 `json:"tn"`
	// FN is the false-negative count.
	FN int64 `json:"fn"`
	// Accuracy is (TP + TN) / Total rounded to four decimal places.
	Accuracy float64 `json:"accuracy"`
	// Precision is TP / (TP + FP) rounded to four decimal places, or 0 when no positives are predicted.
	Precision float64 `json:"precision"`
	// Recall is TP / (TP + FN) rounded to four decimal places, or 0 when no positive labels exist.
	Recall float64 `json:"recall"`
	// F1 is the harmonic mean of Precision and Recall rounded to four decimal places.
	F1 float64 `json:"f1"`
	// PositiveRate is (TP + FN) / Total rounded to four decimal places.
	PositiveRate float64 `json:"positiveRate"`
	// ImbalanceRatio is max(pos/neg, neg/pos) rounded to four decimal places, or nil when either class is empty (JSON null matching JS Infinity).
	ImbalanceRatio *float64 `json:"imbalanceRatio"`
	// ImbalanceWarning is true when ImbalanceRatio is at least maxImbalanceRatio (including single-class inputs).
	ImbalanceWarning bool `json:"imbalanceWarning"`
}

func round4(n float64) float64 {
	return math.Floor(n*10000+0.5) / 10000
}

func checkedInc(v int64) (int64, error) {
	if v == math.MaxInt64 {
		return 0, ErrOverflow
	}
	return v + 1, nil
}

// ScoreBinaryPredictions evaluates binary labels against probability scores at threshold and flags class imbalance at or above maxImbalanceRatio.
func ScoreBinaryPredictions(labels []int64, scores []float64, threshold float64, maxImbalanceRatio float64) (BinaryMetrics, error) {
	if len(labels) == 0 || len(scores) == 0 {
		if len(labels) == 0 {
			return BinaryMetrics{}, ErrEmptyInput
		}
		return BinaryMetrics{}, ErrLengthMismatch
	}
	if len(labels) != len(scores) {
		return BinaryMetrics{}, ErrLengthMismatch
	}
	if math.IsNaN(threshold) || math.IsInf(threshold, 0) || threshold < 0 || threshold > 1 {
		return BinaryMetrics{}, ErrInvalidThreshold
	}

	var tp, fp, tn, fn int64
	var err error
	for i := range labels {
		y := labels[i]
		p := scores[i]
		if y != 0 && y != 1 {
			return BinaryMetrics{}, ErrMalformedInput
		}
		if math.IsNaN(p) || math.IsInf(p, 0) || p < 0 || p > 1 {
			return BinaryMetrics{}, ErrMalformedInput
		}
		if p >= threshold {
			if y == 1 {
				tp, err = checkedInc(tp)
			} else {
				fp, err = checkedInc(fp)
			}
		} else {
			if y == 0 {
				tn, err = checkedInc(tn)
			} else {
				fn, err = checkedInc(fn)
			}
		}
		if err != nil {
			return BinaryMetrics{}, err
		}
	}

	total := int64(len(labels))
	if tp > math.MaxInt64-fn || tn > math.MaxInt64-fp {
		return BinaryMetrics{}, ErrOverflow
	}
	pos := tp + fn
	neg := tn + fp

	precision := 0.0
	if tp+fp > 0 {
		precision = float64(tp) / float64(tp+fp)
	}
	recall := 0.0
	if pos > 0 {
		recall = float64(tp) / float64(pos)
	}
	f1 := 0.0
	if precision+recall > 0 {
		f1 = (2 * precision * recall) / (precision + recall)
	}

	var ratioVal float64
	var ratioPtr *float64
	if pos == 0 || neg == 0 {
		ratioVal = math.Inf(1)
	} else {
		ratioVal = math.Max(float64(pos)/float64(neg), float64(neg)/float64(pos))
		rounded := round4(ratioVal)
		ratioPtr = &rounded
	}

	return BinaryMetrics{
		Total:            total,
		TP:               tp,
		FP:               fp,
		TN:               tn,
		FN:               fn,
		Accuracy:         round4(float64(tp+tn) / float64(total)),
		Precision:        round4(precision),
		Recall:           round4(recall),
		F1:               round4(f1),
		PositiveRate:     round4(float64(pos) / float64(total)),
		ImbalanceRatio:   ratioPtr,
		ImbalanceWarning: ratioVal >= maxImbalanceRatio,
	}, nil
}
