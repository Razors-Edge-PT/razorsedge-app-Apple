import 'dart:math' as math;

/// Personal estimates use effective repetitions (completed + recorded RIR).
/// GoodLift continues on the same curve above 100. Alternative estimates are
/// offered through 100 effective reps, with Brzycki limited to r < 37.
/// An unavailable estimate is null. No estimate changes recorded set data.
enum E1rmFormula {
  goodlift('GoodLift'), epley('Epley'), brzycki('Brzycki'), wathen('Wathen');

  const E1rmFormula(this.label);
  final String label;

  static E1rmFormula fromStored(Object? value) =>
      values.where((f) => f.name == value).firstOrNull ?? goodlift;

  bool supports(num reps, [num rir = 0]) {
    final r = reps + rir;
    return reps.isFinite && reps >= 1 && rir.isFinite && r.isFinite && r >= 1 &&
        (this == goodlift || r <= 100) && (this != brzycki || r < 37);
  }

  double? _factor(num reps, num rir) {
    if (!supports(reps, rir)) return null;
    final r = (reps + rir).toDouble();
    if (r == 1) return 1;
    switch (this) {
      case goodlift:
        final x = r - 1;
        // Algebraically identical forms avoid overflow when x is very large.
        final y = x <= 24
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
    final factor = _factor(reps, rir);
    if (factor == null || weight <= 0 || !weight.isFinite) return null;
    final result = weight * factor;
    return result.isFinite ? result : null;
  }

  double? weightFor(num target, num reps, [num rir = 0]) {
    final factor = _factor(reps, rir);
    if (factor == null || target <= 0 || !target.isFinite) return null;
    final result = target / factor;
    return result > 0 && result.isFinite ? result : null;
  }

  /// Continuous inverse before the hint engine applies its prescription rules.
  double? repsFor(num target, num weight, [num rir = 0]) {
    if (!target.isFinite || !weight.isFinite || !rir.isFinite ||
        weight <= 0 || target < weight) return null;
    final ratio = target / weight;
    if (!ratio.isFinite) return null;
    double effective = 1;
    if (ratio > 1) {
      switch (this) {
        case goodlift:
          final y = 36 * ((ratio - 1) / ratio);
          if (y >= 24) return null;
          effective = 1 + y / math.sqrt((1 - y / 24) * (1 + y / 24));
        case epley:
          effective = 30 * (ratio - 1);
        case brzycki:
          effective = 37 - 36 / ratio;
        case wathen:
          final residual = (100 / ratio - 48.8) / 53.8;
          if (residual <= 0) return null;
          effective = -math.log(residual) / 0.075;
      }
      // Epley and Wathen use the measured single at exactly one rep.
      if (effective <= 1) return null;
    }
    // Remove floating-point noise at inclusive domain endpoints only.
    if (this != goodlift && (effective - 100).abs() < 1e-10) effective = 100;
    var completed = effective - rir;
    if ((completed - 1).abs() < 1e-12) completed = 1;
    return supports(completed, rir) ? completed : null;
  }
}

/// Official callers can supply only completed repetitions and competition load.
double officialE1rm(num weight, num completedReps) =>
    E1rmFormula.goodlift.estimate(weight, completedReps) ?? 0;
