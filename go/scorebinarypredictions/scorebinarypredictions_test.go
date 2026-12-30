package scorebinarypredictions

import (
	"errors"
	"math"
	"testing"
)

func TestBalancedPerfectPredictions(t *testing.T) {
	got, err := ScoreBinaryPredictions([]int64{1, 0, 1, 0}, []float64{0.9, 0.1, 0.8, 0.2}, 0.5, 5)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got.Total != 4 || got.TP != 2 || got.TN != 2 || got.F1 != 1 || got.ImbalanceWarning {
		t.Fatalf("unexpected metrics: %+v", got)
	}
	if got.ImbalanceRatio == nil || *got.ImbalanceRatio != 1 {
		t.Fatalf("expected imbalanceRatio=1, got %v", got.ImbalanceRatio)
	}
}

func TestEmptyLabelsReturnsError(t *testing.T) {
	_, err := ScoreBinaryPredictions([]int64{}, []float64{}, 0.5, 5)
	if !errors.Is(err, ErrEmptyInput) {
		t.Fatalf("expected ErrEmptyInput, got %v", err)
	}
}

func TestZeroThresholdClassifiesAllAsPositive(t *testing.T) {
	got, err := ScoreBinaryPredictions([]int64{1, 0, 1, 0}, []float64{0, 0, 0, 0}, 0, 5)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got.TP != 2 || got.FP != 2 || got.Recall != 1 || got.Precision != 0.5 {
		t.Fatalf("unexpected metrics: %+v", got)
	}
}

func TestLimitSingleClassSetsNilRatioAndWarning(t *testing.T) {
	got, err := ScoreBinaryPredictions([]int64{1, 1, 1}, []float64{0.8, 0.2, 0.9}, 0.5, 5)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got.ImbalanceRatio != nil || !got.ImbalanceWarning {
		t.Fatalf("expected nil imbalanceRatio and warning=true, got %+v", got)
	}
}

func TestNegativeThresholdIsInvalid(t *testing.T) {
	_, err := ScoreBinaryPredictions([]int64{1, 0}, []float64{0.5, 0.5}, -0.1, 5)
	if !errors.Is(err, ErrInvalidThreshold) {
		t.Fatalf("expected ErrInvalidThreshold, got %v", err)
	}
}

func TestInvalidLengthMismatchAndMalformedInputs(t *testing.T) {
	if _, err := ScoreBinaryPredictions([]int64{1, 0}, []float64{0.5}, 0.5, 5); !errors.Is(err, ErrLengthMismatch) {
		t.Fatalf("expected ErrLengthMismatch, got %v", err)
	}
	if _, err := ScoreBinaryPredictions([]int64{1, 2}, []float64{0.5, 0.5}, 0.5, 5); !errors.Is(err, ErrMalformedInput) {
		t.Fatalf("expected ErrMalformedInput for label=2, got %v", err)
	}
	if _, err := ScoreBinaryPredictions([]int64{1, 0}, []float64{math.NaN(), 0.2}, 0.5, 5); !errors.Is(err, ErrMalformedInput) {
		t.Fatalf("expected ErrMalformedInput for NaN score, got %v", err)
	}
}

func TestDuplicateBoundaryScoresMatchThresholdRule(t *testing.T) {
	got, err := ScoreBinaryPredictions([]int64{1, 0, 1, 0}, []float64{0.5, 0.5, 0.5, 0.5}, 0.5, 1)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got.TP != 2 || got.FP != 2 || !got.ImbalanceWarning {
		t.Fatalf("unexpected metrics: %+v", got)
	}
}
