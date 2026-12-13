import {
  BaseEvaluator,
  type EvaluationCase,
  type EvaluationOutcome,
  type EvaluationResult,
  type EvaluationSummary
} from "./base";

export interface EvaluationThresholds {
  /** Minimum fraction of passing cases (0..1). */
  minPassRate?: number;
  /** Minimum average score (0..1). */
  minAverageScore?: number;
  /** Maximum p95 case duration in milliseconds. */
  maxP95DurationMs?: number;
}

export interface EvaluationSuiteConfig<TInput, TExpected, TActual> {
  name: string;
  cases: Array<EvaluationCase<TInput, TExpected>>;
  target: (input: TInput) => Promise<TActual> | TActual;
  evaluator:
    | BaseEvaluator<TActual, TExpected>
    | ((actual: TActual, expected: TExpected) => Promise<EvaluationOutcome> | EvaluationOutcome);
  thresholds?: EvaluationThresholds;
}

export interface EvaluationSuiteReport<TInput, TExpected, TActual>
  extends EvaluationSummary<TInput, TExpected, TActual> {
  name: string;
  passRate: number;
  p50DurationMs: number;
  p95DurationMs: number;
  passedGate: boolean;
  gateFailures: string[];
}

function percentile(sortedValues: number[], p: number): number {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1)
  );
  return sortedValues[idx];
}

/**
 * runEvaluationSuite — measured task evaluation runner with per-case error
 * isolation, latency percentiles, and CI quality gate thresholds.
 */
export async function runEvaluationSuite<TInput, TExpected, TActual>(
  config: EvaluationSuiteConfig<TInput, TExpected, TActual>
): Promise<EvaluationSuiteReport<TInput, TExpected, TActual>> {
  const startedAt = Date.now();
  const results: Array<EvaluationResult<TInput, TExpected, TActual>> = [];

  const evaluate = async (actual: TActual, expected: TExpected): Promise<EvaluationOutcome> => {
    if (config.evaluator instanceof BaseEvaluator) {
      return config.evaluator.evaluate(actual, expected);
    }
    return config.evaluator(actual, expected);
  };

  const thresholds = config.thresholds ?? {};
  for (const [key, value] of Object.entries(thresholds)) {
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
      throw new Error(`Evaluation threshold "${key}" must be a finite number (got ${String(value)}).`);
    }
  }

  let invalidScoreCount = 0;

  for (let index = 0; index < config.cases.length; index++) {
    const testCase = config.cases[index];
    const caseId = testCase.id ?? `case_${index + 1}`;
    const caseStartedAt = Date.now();

    try {
      const actual = await config.target(testCase.input);
      const outcome = await evaluate(actual, testCase.expected);
      const validScore = typeof outcome.score === "number" && Number.isFinite(outcome.score);
      if (!validScore) {
        invalidScoreCount += 1;
      }
      const normalizedScore = validScore ? outcome.score : 0;
      const normalizedPassed = validScore ? Boolean(outcome.passed) : false;
      const feedback = validScore
        ? outcome.feedback
        : `Invalid non-finite evaluation score (${String(outcome.score)}).${
            outcome.feedback ? ` ${outcome.feedback}` : ""
          }`;

      results.push({
        caseId,
        input: testCase.input,
        expected: testCase.expected,
        actual,
        passed: normalizedPassed,
        score: normalizedScore,
        feedback,
        durationMs: Date.now() - caseStartedAt,
        metadata: testCase.metadata
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push({
        caseId,
        input: testCase.input,
        expected: testCase.expected,
        actual: undefined as unknown as TActual,
        passed: false,
        score: 0,
        feedback: `Target threw error: ${message}`,
        durationMs: Date.now() - caseStartedAt,
        metadata: testCase.metadata
      });
    }
  }

  const total = results.length;
  const passed = results.filter((r) => r.passed).length;
  const failed = total - passed;
  const passRate = total === 0 ? 0 : passed / total;
  const averageScore =
    total === 0 ? 0 : results.reduce((sum, r) => sum + r.score, 0) / total;

  const sortedDurations = results.map((r) => r.durationMs).sort((a, b) => a - b);
  const p50DurationMs = percentile(sortedDurations, 50);
  const p95DurationMs = percentile(sortedDurations, 95);

  const gateFailures: string[] = [];

  if (invalidScoreCount > 0) {
    gateFailures.push(
      `${invalidScoreCount} case(s) produced invalid non-finite scores.`
    );
  }
  if (!Number.isFinite(passRate)) {
    gateFailures.push(`Pass rate is non-finite (${String(passRate)}).`);
  } else if (thresholds.minPassRate !== undefined && !(passRate >= thresholds.minPassRate)) {
    gateFailures.push(
      `Pass rate ${(passRate * 100).toFixed(1)}% is below threshold ${(thresholds.minPassRate * 100).toFixed(1)}%.`
    );
  }
  if (!Number.isFinite(averageScore)) {
    gateFailures.push(`Average score is non-finite (${String(averageScore)}).`);
  } else if (
    thresholds.minAverageScore !== undefined &&
    !(averageScore >= thresholds.minAverageScore)
  ) {
    gateFailures.push(
      `Average score ${averageScore.toFixed(3)} is below threshold ${thresholds.minAverageScore.toFixed(3)}.`
    );
  }
  if (
    thresholds.maxP95DurationMs !== undefined &&
    !(p95DurationMs <= thresholds.maxP95DurationMs)
  ) {
    gateFailures.push(
      `p95 duration ${p95DurationMs}ms exceeds threshold ${thresholds.maxP95DurationMs}ms.`
    );
  }

  return {
    name: config.name,
    total,
    passed,
    failed,
    passRate,
    averageScore,
    p50DurationMs,
    p95DurationMs,
    durationMs: Date.now() - startedAt,
    passedGate: gateFailures.length === 0,
    gateFailures,
    results
  };
}
