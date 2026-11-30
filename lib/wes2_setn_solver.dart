/// Bounded weight × reps candidate solver for WES2 Set 2 and beyond.
///
/// The WES cascade gives every set after the first a target E1RM (previous
/// resolved E1RM minus the group drop-off). This solver answers the follow-up
/// question: which legal combination of weight and reps lands closest to that
/// target?
///
/// The old Set N logic was sequential — anchor on the previous weight, reverse
/// out a rep count, round it, reverse one weight back out for that rep, snap.
/// That can walk straight past a better pairing: a slightly lighter load with
/// one more rep is often much closer to the target than the same load with two
/// fewer. This solver instead enumerates a small bounded Cartesian space and
/// scores every member on absolute E1RM error.
///
/// Everything here is pure and progression-model agnostic. It never sees which
/// model produced Set 1's hint — only the previous set's *resolved* numbers
/// (`actual ?? hint`). Add Reps, Smart Progression and Linear all feed the same
/// cascade.
///
/// ## Units
///
/// Weights in and out are DISPLAY-ADDED units — for a bodyweight exercise that
/// is the load added on top of the athlete, not the absolute load. Candidate
/// generation, the previous-weight boundary and the tie-breakers all operate in
/// display units. Only the E1RM scoring converts, via the caller's
/// [toAbsolute] hook. Absolute and display kilos are never compared.
library;

import 'dart:math' as math;

import 'e1rm.dart';
import 'increment_grid.dart';
import 'periodization_model_utils.dart';

/// The winning weight × reps pairing, with the score that won it.
class Wes2SetNChoice {
  const Wes2SetNChoice({
    required this.weight,
    required this.reps,
    required this.e1rm,
    required this.error,
  });

  /// Chosen weight in DISPLAY-ADDED units.
  final double weight;

  /// Chosen rep count.
  final int reps;

  /// E1RM this pairing produces, computed on ABSOLUTE load.
  final double e1rm;

  /// Absolute distance from the set's target E1RM.
  final double error;

  @override
  String toString() => 'Wes2SetNChoice($weight × $reps, '
      'e1rm=${e1rm.toStringAsFixed(3)}, err=${error.toStringAsFixed(3)})';
}

/// Where a rep search centre came from. Reported so a wrong centre is
/// diagnosable instead of invisible.
enum Wes2CentreSource { constraint, inverse, clamp, fallback }

/// The rep the bounded search is centred on, with its provenance.
class Wes2SetNCentre {
  const Wes2SetNCentre(this.rep, this.source);
  final int rep;
  final Wes2CentreSource source;

  @override
  String toString() => '$rep (${source.name})';
}

/// Bounded candidate generation and scoring for Set 2+.
class Wes2SetNSolver {
  Wes2SetNSolver._();

  /// The rep count this set's target implies at [absoluteWeight].
  ///
  /// The old centre was the set's OWN previous rep hint, then the plan target:
  /// the first fed a set's stale output back into its own search, and the
  /// second centred the window on a number unrelated to the live target (after
  /// Set 1 of 20×20@0, Set 2's target of 41.35 was searched around the planned
  /// 10 reps, and 20×15 = 36.0 was the closest the window could reach).
  ///
  /// Inputs are validated BEFORE the inverse: `reverseCalculateReps` clamps to
  /// 1–45, and `double.nan.clamp(1, 45)` returns 45 — a NaN would silently look
  /// like a legitimate 45-rep centre.
  ///
  /// [constrainedReps] wins outright; otherwise the inverse at
  /// [absoluteWeight]; otherwise [fallbackReps] (the previous set's reps) or 8.
  static Wes2SetNCentre centre({
    E1rmFormula formula = E1rmFormula.goodlift,
    int? constrainedReps,
    required double targetE1rm,
    required double? absoluteWeight,
    required double thisRir,
    int? fallbackReps,
  }) {
    if (constrainedReps != null && constrainedReps > 0) {
      return Wes2SetNCentre(constrainedReps, Wes2CentreSource.constraint);
    }
    final int fallback =
        (fallbackReps != null && fallbackReps > 0) ? fallbackReps : 8;

    if (!targetE1rm.isFinite || targetE1rm <= 0) {
      return Wes2SetNCentre(fallback, Wes2CentreSource.fallback);
    }
    final double? w = absoluteWeight;
    if (w == null || !w.isFinite || w <= 0) {
      return Wes2SetNCentre(fallback, Wes2CentreSource.fallback);
    }
    if (!thisRir.isFinite) {
      return Wes2SetNCentre(fallback, Wes2CentreSource.fallback);
    }

    final double raw = PeriodizationModelUtils.reverseCalculateReps(
      targetE1RM: targetE1rm,
      weight: w,
      baseWeight: w,
      rir: thisRir, formula: formula,
    );
    if (!raw.isFinite || raw <= 0) {
      return Wes2SetNCentre(fallback, Wes2CentreSource.fallback);
    }
    // reverseCalculateReps clamps to [1, 45]; landing exactly on a bound is
    // reported as a clamp so an out-of-range target is visible in traces.
    final bool clamped = raw == 1.0 || raw == 45.0;
    return Wes2SetNCentre(
      raw.round().clamp(1, 100),
      clamped ? Wes2CentreSource.clamp : Wes2CentreSource.inverse,
    );
  }

  /// How far the rep search reaches either side of the preferred rep centre.
  static const int repSpan = 5;

  /// How many lattice members below the previous weight stay in play.
  static const int weightStepsDown = 2;

  /// How many lattice members above the previous weight open up once the
  /// previous set carries an ACTUAL RIR above [highRirThreshold].
  static const int weightStepsUp = 2;

  /// Only an ACTUAL previous-set RIR strictly above this unlocks heavier loads.
  static const double highRirThreshold = 2.5;

  /// The largest absolute E1RM error, in kg, the bounded search may leave
  /// before lighter weights are tried. See [chooseExpandingDown].
  static const double e1rmToleranceKg = 1.2;

  /// Errors within this of each other count as equal and go to the tie-breakers.
  static const double _errEps = 1e-9;

  /// True when [error] needs no further search. Exactly [e1rmToleranceKg] is
  /// still within tolerance.
  static bool isWithinTolerance(double error) =>
      error <= e1rmToleranceKg + _errEps;

  /// True when the previous set's ACTUAL RIR permits heavier generated loads.
  ///
  /// This is the single gate for the whole heavier-weight permission. A HINTED
  /// or planned RIR — however high — never opens it: the athlete has to have
  /// actually reported leaving more than [highRirThreshold] reps in reserve.
  static bool mayIncrease(double? previousActualRir) =>
      previousActualRir != null && previousActualRir > highRirThreshold;

  /// The legal generated-weight candidates for this set, ascending.
  ///
  /// Anchored on `W0 = greatest lattice member <= previousResolvedDisplayWeight`
  /// so an off-grid previous weight (say a hand-typed 38.2) never snaps UPWARD
  /// through itself. From there:
  ///
  ///  * always: `W0`, and [weightStepsDown] members below it;
  ///  * additionally, when [mayIncrease] holds for [previousActualRir],
  ///    [weightStepsUp] members above `W0`.
  ///
  /// Members come from [grid] itself rather than arithmetic — with a secondary
  /// increment the lattice is not uniform, so `w - primary` is not generally a
  /// valid weight.
  ///
  /// [keepCandidate] filters the result in display units; the caller uses it to
  /// drop weights that would produce a non-positive absolute load.
  static List<double> weightCandidates({
    required double previousResolvedDisplayWeight,
    required double? previousActualRir,
    required IncrementGrid grid,
    bool Function(double displayWeight)? keepCandidate,
  }) {
    final out = <double>[];

    final double? w0 = grid.previousOrSame(previousResolvedDisplayWeight);
    if (w0 == null) return const <double>[];
    out.add(w0);

    double cursor = w0;
    for (int i = 0; i < weightStepsDown; i++) {
      final next = grid.previous(cursor);
      if (next == null) break;
      out.add(next);
      cursor = next;
    }

    if (mayIncrease(previousActualRir)) {
      cursor = w0;
      for (int i = 0; i < weightStepsUp; i++) {
        cursor = grid.next(cursor);
        out.add(cursor);
      }
    }

    final seen = <double>[];
    for (final w in out) {
      if (!w.isFinite) continue;
      if (keepCandidate != null && !keepCandidate(w)) continue;
      if (seen.any((s) => (s - w).abs() < 1e-9)) continue;
      seen.add(w);
    }
    seen.sort();
    return seen;
  }

  /// The legal rep candidates for this set: `preferredRep ± `[repSpan]`,
  /// inclusive, clamped to the valid WES rep range.
  ///
  /// The span is deliberately bounded — the search is meant to stay in the
  /// neighbourhood of the set's intended rep target, not roam the whole range
  /// hunting for an arithmetically closer E1RM.
  static List<int> repCandidates({
    required int preferredRep,
    int minRep = 1,
    int maxRep = 100,
  }) {
    final centre = preferredRep.clamp(minRep, maxRep);
    final out = <int>[];
    for (int r = centre - repSpan; r <= centre + repSpan; r++) {
      if (r < minRep || r > maxRep) continue;
      out.add(r);
    }
    return out;
  }

  /// Scores every `weight × reps` pairing and returns the best one.
  ///
  /// ## Scoring
  ///
  /// Primary criterion, always: the smallest absolute difference between the
  /// pairing's E1RM and [targetE1rm]. There is no standing preference for
  /// adjusting weight over reps or the other way round — whichever pairing gets
  /// closest to the target wins, whether that means the same load with fewer
  /// reps, a lighter load with the same reps, or two steps down with three more.
  ///
  /// ## Ties
  ///
  /// Candidate iteration order must never decide the outcome, so pairings whose
  /// errors are equal within [_errEps] fall through an explicit ladder:
  ///
  ///  1. smallest `|reps - preferredRep|`
  ///  2. smallest `|weight - previousResolvedDisplayWeight|`
  ///  3. lower rep count
  ///  4. lower weight
  ///
  /// Steps 3 and 4 are total over the candidate space, so the result is fully
  /// deterministic. Step 3 keeps the lower rep count, matching the tie-break the
  /// previous WES rep selector used.
  ///
  /// Returns null when either candidate list is empty, or when [formula]
  /// supports none of the reps.
  static Wes2SetNChoice? choose({
    E1rmFormula formula = E1rmFormula.goodlift,
    required double targetE1rm,
    required List<double> weightCandidates,
    required List<int> repCandidates,
    required double thisRir,
    required int preferredRep,
    required double previousResolvedDisplayWeight,
    double Function(double displayWeight)? toAbsolute,
  }) {
    if (weightCandidates.isEmpty || repCandidates.isEmpty) return null;

    Wes2SetNChoice? best;
    double bestRepDist = double.infinity;
    double bestWeightDist = double.infinity;

    for (final w in weightCandidates) {
      final absW = toAbsolute == null ? w : toAbsolute(w);
      for (final r in repCandidates) {
        final e1rm =
            PeriodizationModelUtils.calculateE1RM(absW, r.toDouble(), thisRir, formula: formula);
        if (e1rm <= 0) continue;
        final err = (e1rm - targetE1rm).abs();
        final repDist = (r - preferredRep).abs().toDouble();
        final weightDist = (w - previousResolvedDisplayWeight).abs();

        if (best == null) {
          best = Wes2SetNChoice(weight: w, reps: r, e1rm: e1rm, error: err);
          bestRepDist = repDist;
          bestWeightDist = weightDist;
          continue;
        }

        if (err < best.error - _errEps) {
          best = Wes2SetNChoice(weight: w, reps: r, e1rm: e1rm, error: err);
          bestRepDist = repDist;
          bestWeightDist = weightDist;
          continue;
        }
        if (err > best.error + _errEps) continue;

        // Errors are effectively equal — walk the documented tie ladder.
        final bool take;
        if ((repDist - bestRepDist).abs() > _errEps) {
          take = repDist < bestRepDist;
        } else if ((weightDist - bestWeightDist).abs() > _errEps) {
          take = weightDist < bestWeightDist;
        } else if (r != best.reps) {
          take = r < best.reps;
        } else {
          take = w < best.weight - _errEps;
        }

        if (take) {
          best = Wes2SetNChoice(weight: w, reps: r, e1rm: e1rm, error: err);
          bestRepDist = repDist;
          bestWeightDist = weightDist;
        }
      }
    }

    return best;
  }

  /// [choose], then lighter weights when its winner misses the target by more
  /// than [e1rmToleranceKg].
  ///
  /// A bounded winner within tolerance is returned untouched. Otherwise the
  /// members of [grid] below [weightCandidates] are tried one at a time, each
  /// with every one of [repCandidates]:
  ///
  ///  * the first member with a pairing within tolerance ends the search, and
  ///    the best pairing AT THAT MEMBER wins;
  ///  * if no member has one, the closest pairing of the whole search wins, by
  ///    the same scoring and tie ladder as [choose].
  ///
  /// This only ever adds lighter weights and never moves the rep window. It is
  /// for GENERATED weights: a typed or BB3-locked weight must use [choose].
  ///
  /// ## Why it ends, and stays cheap
  ///
  /// E1RM is load × f(reps + RIR), so for any one rep count a lighter weight
  /// always scores lower, and the same reps score highest and lowest at every
  /// weight. Those two reps are found by scoring, not from the rep order, and
  /// only among reps [formula] supports (Brzycki stops below 37 total reps).
  ///
  ///  * Once the highest-scoring rep is at or below the target, every lighter
  ///    weight is further from it, so the search stops.
  ///  * While even the lowest-scoring rep is over the target by more than the
  ///    tolerance, no weight can be accepted and each lighter one is closer
  ///    than the last. A binary search skips that stretch, resuming on a grid
  ///    member that is still inside it, so the result is the same as stepping
  ///    through every member. Weight entries have no upper limit: without
  ///    this, one mistyped load could mean millions of steps.
  ///
  /// [keepCandidate] must be monotonic: if it rejects a weight, it must reject
  /// every lighter one. [toAbsolute] must never turn a lighter weight into a
  /// heavier load.
  static Wes2SetNChoice? chooseExpandingDown({
    E1rmFormula formula = E1rmFormula.goodlift,
    required double targetE1rm,
    required List<double> weightCandidates,
    required List<int> repCandidates,
    required double thisRir,
    required int preferredRep,
    required double previousResolvedDisplayWeight,
    required IncrementGrid grid,
    bool Function(double displayWeight)? keepCandidate,
    double Function(double displayWeight)? toAbsolute,
  }) {
    Wes2SetNChoice? search(List<double> weights) => choose(
          targetE1rm: targetE1rm,
          weightCandidates: weights,
          repCandidates: repCandidates,
          thisRir: thisRir,
          preferredRep: preferredRep,
          previousResolvedDisplayWeight: previousResolvedDisplayWeight,
          toAbsolute: toAbsolute, formula: formula,
        );

    final Wes2SetNChoice? bounded = search(weightCandidates);
    if (bounded == null ||
        !bounded.error.isFinite ||
        isWithinTolerance(bounded.error)) {
      return bounded;
    }

    double score(double w, int r) => PeriodizationModelUtils.calculateE1RM(
        toAbsolute == null ? w : toAbsolute(w), r.toDouble(), thisRir, formula: formula);
    bool keep(double w) => keepCandidate == null || keepCandidate(w);

    double cursor = weightCandidates.reduce(math.min);
    // Never empty: the bounded search above found a supported rep.
    final List<int> supportedReps =
        repCandidates.where((r) => formula.supports(r, thisRir)).toList();
    int lowestRep = supportedReps.first;
    int highestRep = lowestRep;
    for (final r in supportedReps) {
      if (score(cursor, r) < score(cursor, lowestRep)) lowestRep = r;
      if (score(cursor, r) > score(cursor, highestRep)) highestRep = r;
    }

    final searched = <double>[...weightCandidates];

    // Skip the stretch where every rep is too heavy to be accepted.
    bool tooHeavy(double w) =>
        keep(w) &&
        score(w, lowestRep) - targetE1rm > e1rmToleranceKg + _errEps;
    if (tooHeavy(cursor)) {
      double lo = 0.0;
      double hi = cursor; // always tooHeavy
      while (hi - lo > grid.primary) {
        final double mid = lo + (hi - lo) / 2;
        if (mid <= lo || mid >= hi) break; // out of floating-point precision
        if (tooHeavy(mid)) {
          hi = mid;
        } else {
          lo = mid;
        }
      }
      final double resume = grid.next(hi);
      if (resume < cursor) {
        cursor = resume;
        searched.add(cursor);
      }
    }

    while (score(cursor, highestRep) > targetE1rm) {
      final double? next = grid.previous(cursor);
      // Bottom of the lattice, or a load too large for one step to register.
      if (next == null || next >= cursor) break;
      if (!keep(next)) break;
      cursor = next;

      final Wes2SetNChoice? here = search(<double>[cursor]);
      if (here != null && isWithinTolerance(here.error)) return here;
      searched.add(cursor);
    }

    return search(searched);
  }
}
