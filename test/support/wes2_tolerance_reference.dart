// The Set 2+ E1RM tolerance rule, written the literal way.
//
// Deliberately not a call into the solver's search: it scores with the
// athlete's formula (leaving out reps it does not cover), walks EVERY lattice
// member below the bounded candidates down to the bottom, and applies the
// documented tie ladder itself. It has no early stop and skips no weights, so
// agreeing with it proves the production shortcuts never change a result.
import 'package:localtest222/e1rm.dart';
import 'package:localtest222/increment_grid.dart';
import 'package:localtest222/periodization_model_utils.dart';

/// Which part of the rule decided the result.
enum ToleranceOutcome { boundedKept, expanded, unattainable }

class ToleranceReference {
  const ToleranceReference(
      this.weight, this.reps, this.error, this.outcome, this.extraSteps);
  final double weight;
  final int reps;
  final double error;
  final ToleranceOutcome outcome;

  /// How many members below the bounded candidates were tried.
  final int extraSteps;

  @override
  String toString() => '$weight x $reps (err $error, ${outcome.name}, '
      '$extraSteps extra steps)';
}

ToleranceReference toleranceReference({
  E1rmFormula formula = E1rmFormula.goodlift,
  required double target,
  required List<double> bounded,
  required List<int> reps,
  required double rir,
  required int preferredRep,
  required double prevWeight,
  required IncrementGrid grid,
  bool Function(double displayWeight)? keep,
  double Function(double displayWeight)? toAbs,
}) {
  const double tolerance = 1.2 + 1e-9;

  ({double w, int r, double err}) best(Iterable<double> weights) {
    ({double w, int r, double err})? top;
    for (final double w in weights) {
      for (final int r in reps) {
        if (!formula.supports(r, rir)) continue;
        final double err = (PeriodizationModelUtils.calculateE1RM(
                    toAbs == null ? w : toAbs(w), r.toDouble(), rir,
                    formula: formula) -
                target)
            .abs();
        final ({double w, int r, double err})? t = top;
        bool take = t == null || err < t.err - 1e-9;
        if (t != null && (err - t.err).abs() <= 1e-9) {
          final int repDist = (r - preferredRep).abs();
          final int topRepDist = (t.r - preferredRep).abs();
          final double wDist = (w - prevWeight).abs();
          final double topWDist = (t.w - prevWeight).abs();
          if (repDist != topRepDist) {
            take = repDist < topRepDist;
          } else if ((wDist - topWDist).abs() > 1e-9) {
            take = wDist < topWDist;
          } else if (r != t.r) {
            take = r < t.r;
          } else {
            take = w < t.w;
          }
        }
        if (take) top = (w: w, r: r, err: err);
      }
    }
    return top!;
  }

  final first = best(bounded);
  if (first.err <= tolerance) {
    return ToleranceReference(
        first.w, first.r, first.err, ToleranceOutcome.boundedKept, 0);
  }

  final List<double> tried = <double>[...bounded];
  double cursor = bounded.reduce((a, b) => a < b ? a : b);
  int steps = 0;
  while (true) {
    final double? next = grid.previous(cursor);
    if (next == null || (keep != null && !keep(next))) break;
    cursor = next;
    steps++;
    final here = best(<double>[cursor]);
    if (here.err <= tolerance) {
      return ToleranceReference(
          here.w, here.r, here.err, ToleranceOutcome.expanded, steps);
    }
    tried.add(cursor);
  }
  final closest = best(tried);
  return ToleranceReference(closest.w, closest.r, closest.err,
      ToleranceOutcome.unattainable, steps);
}
