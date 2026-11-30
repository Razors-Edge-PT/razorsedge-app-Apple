import 'dart:math' as math;

/// Estimated one-rep-max (E1RM) curves.
///
/// GoodLift is the official competition curve ([officialE1rm]: completed reps
/// only, never RIR) and the default personal one. The others are personal
/// choices and never reach a competitive score. No estimate changes recorded
/// set data.
///
/// ## Personal estimates
///
/// These use EFFECTIVE reps: completed reps + recorded RIR.
///
///  * Fewer than one effective rep counts as one (a failed rep can be logged
///    with a negative RIR), so an estimate is never below the weight lifted.
///  * GoodLift has no upper limit. It levels off towards three times the
///    weight.
///  * The others cover 1 to 100 COMPLETED reps. RIR may take the effective
///    reps past 100.
///  * Brzycki also needs fewer than 37 effective reps: it is undefined there.
///  * Epley and Wathen give the lifted weight at exactly one effective rep.
///
/// Outside its range a curve has no estimate (null). It is never swapped for
/// another curve, which would rank one exercise's history on two scales.
///
/// Every curve only rises with reps, which [prescribeReps] relies on.
enum E1rmFormula {
  goodlift('GoodLift'),
  epley('Epley'),
  brzycki('Brzycki'),
  wathen('Wathen');

  const E1rmFormula(this.label);
  final String label;

  /// The most completed reps the alternatives to GoodLift cover.
  static const int maxAlternativeReps = 100;

  /// Brzycki is undefined from this many effective reps.
  static const int brzyckiLimit = 37;

  /// Unknown and missing values are GoodLift, the default.
  static E1rmFormula fromStored(Object? value) =>
      values.where((f) => f.name == value).firstOrNull ?? goodlift;

  static double _effective(num reps, num rir) =>
      math.max(1.0, (reps + rir).toDouble());

  bool supports(num reps, [num rir = 0]) {
    if (!reps.isFinite || !rir.isFinite || !(reps + rir).isFinite) return false;
    if (reps < 1) return false;
    if (this == goodlift) return true;
    if (reps > maxAlternativeReps) return false;
    return this != brzycki || _effective(reps, rir) < brzyckiLimit;
  }

  double? _factor(num reps, num rir) {
    if (!supports(reps, rir)) return null;
    final double r = _effective(reps, rir);
    if (r == 1) return 1;
    switch (this) {
      case goodlift:
        // functions/showcase/e1rm_spec.js performs these same operations in
        // the same order, so both produce identical doubles. The second form
        // is algebraically the same and cannot overflow when x is very large.
        final double x = r - 1;
        final double y = x <= 24
            ? x / math.sqrt(1 + (x / 24) * (x / 24))
            : 24 / math.sqrt(1 + (24 / x) * (24 / x));
        return 36 / (36 - y);
      case epley:
        return 1 + r / 30;
      case brzycki:
        return 36 / (37 - r);
      case wathen:
        return 100 / (48.8 + 53.8 * math.exp(-0.075 * r));
    }
  }

  double? estimate(num weight, num reps, [num rir = 0]) {
    final double? factor = _factor(reps, rir);
    if (factor == null || weight <= 0 || !weight.isFinite) return null;
    final double result = weight * factor;
    return result.isFinite ? result : null;
  }

  double? weightFor(num target, num reps, [num rir = 0]) {
    final double? factor = _factor(reps, rir);
    if (factor == null || target <= 0 || !target.isFinite) return null;
    final double result = target / factor;
    return result > 0 && result.isFinite ? result : null;
  }

  /// The exact (fractional) completed reps that give [target], or null when no
  /// rep count in range does. To suggest reps, use [prescribeReps].
  double? repsFor(num target, num weight, [num rir = 0]) {
    if (!target.isFinite || !weight.isFinite || !rir.isFinite) return null;
    if (weight <= 0 || target < weight) return null;
    final double ratio = target / weight;
    if (!ratio.isFinite) return null;
    double effective = 1;
    if (ratio > 1) {
      switch (this) {
        case goodlift:
          final double y = 36 * ((ratio - 1) / ratio);
          if (y >= 24) return null; // at or past three times the weight
          effective = 1 + y / math.sqrt((1 - y / 24) * (1 + y / 24));
        case epley:
          effective = 30 * (ratio - 1);
        case brzycki:
          effective = 37 - 36 / ratio;
        case wathen:
          final double residual = (100 / ratio - 48.8) / 53.8;
          if (residual <= 0) return null; // past where Wathen levels off
          effective = -math.log(residual) / 0.075;
      }
      // Epley and Wathen jump from the lifted weight at one rep, so a target
      // inside that jump has no exact answer.
      if (effective <= 1) return null;
    }
    double completed = effective - rir;
    // Rounding noise at the ends of the range only.
    if ((completed - 1).abs() < 1e-12) completed = 1;
    if (this != goodlift && (completed - maxAlternativeReps).abs() < 1e-10) {
      completed = maxAlternativeReps.toDouble();
    }
    return supports(completed, rir) ? completed : null;
  }

  /// The most whole completed reps in range at [rir], up to [limit]. Null when
  /// not even one rep is.
  int? maxReps(num rir, [int limit = maxAlternativeReps]) {
    if (!rir.isFinite) return null;
    int most = limit;
    if (this != goodlift) most = math.min(most, maxAlternativeReps);
    if (this == brzycki) most = math.min(most, (brzyckiLimit - rir).ceil() - 1);
    return most >= 1 && supports(most, rir) ? most : null;
  }

  /// The reps to suggest for [target] at [weight], always from 1 to
  /// [maxReps]. A target below what one rep gives is 1 rep. A target that is
  /// out of reach is the most reps allowed. Rounding the result keeps it in
  /// range, because both ends are whole numbers.
  ///
  /// Null only when nothing can be suggested: invalid numbers, or no reps in
  /// range at [rir].
  double? prescribeReps(num target, num weight, [num rir = 0, int limit = 45]) {
    if (!target.isFinite || !weight.isFinite || weight <= 0) return null;
    final int? most = maxReps(rir, limit);
    if (most == null) return null;
    final double ratio = target / weight;
    if (ratio <= _factor(1, rir)!) return 1;
    if (ratio >= _factor(most, rir)!) return most.toDouble();
    // Null is only possible inside the Epley/Wathen jump, where one rep is
    // the closest.
    return repsFor(target, weight, rir)?.clamp(1.0, most.toDouble()) ?? 1;
  }
}

/// The official competition E1RM. It takes only the competition load and the
/// COMPLETED reps, so neither RIR nor a personal formula can reach it. Invalid
/// input scores 0.
double officialE1rm(num weight, num completedReps) =>
    E1rmFormula.goodlift.estimate(weight, completedReps) ?? 0;
