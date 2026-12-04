import 'dart:math' as math;

import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/e1rm.dart';
import 'package:localtest222/wes2_setn_solver.dart';
import 'package:localtest222/increment_grid.dart';
import 'package:localtest222/periodization_model_utils.dart';

import 'support/wes2_tolerance_reference.dart';

/// Unit cover for the WES2 Set 2+ bounded weight × reps candidate solver.
///
/// These tests are pure: no Firestore, no controller, no progression model.
/// They pin the candidate BOUNDS (which weights and reps are legal), the
/// SCORING rule (minimum absolute E1RM error), and the deterministic TIE
/// ladder — the three things the cascade depends on.
///
/// The worked examples were made with Brzycki, the curve in use up to 25 total
/// reps before GoodLift, and still use it, so every one of their numbers is
/// unchanged. The last group pins GoodLift, the default, and the sweeps run
/// every formula.
E1rmFormula curve = E1rmFormula.brzycki;

/// Brute-force reference implementation, written independently of the solver.
/// Used to prove the solver's pick really is the global minimum-error pairing.
({double weight, int reps, double e1rm, double error}) _bruteForce({
  required double targetE1rm,
  required List<double> weights,
  required List<int> reps,
  required double thisRir,
  double Function(double)? toAbsolute,
}) {
  double bestErr = double.infinity;
  double bestW = weights.first;
  int bestR = reps.first;
  double bestE = 0;
  for (final w in weights) {
    final absW = toAbsolute == null ? w : toAbsolute(w);
    for (final r in reps) {
      final e =
          PeriodizationModelUtils.calculateE1RM(absW, r.toDouble(), thisRir,
              formula: curve);
      final err = (e - targetE1rm).abs();
      if (err < bestErr) {
        bestErr = err;
        bestW = w;
        bestR = r;
        bestE = e;
      }
    }
  }
  return (weight: bestW, reps: bestR, e1rm: bestE, error: bestErr);
}

double _e1rm(double w, int r, double rir) =>
    PeriodizationModelUtils.calculateE1RM(w, r.toDouble(), rir,
        formula: curve);

void main() {
  tearDown(() => curve = E1rmFormula.brzycki);

  final grid25 = IncrementGrid(primary: 2.5);

  List<double> weightsFor(double prev, double? prevActualRir,
          {IncrementGrid? grid}) =>
      Wes2SetNSolver.weightCandidates(
        previousResolvedDisplayWeight: prev,
        previousActualRir: prevActualRir,
        grid: grid ?? grid25,
      );

  Wes2SetNChoice? choose({
    required double target,
    required List<double> weights,
    required List<int> reps,
    required double rir,
    required int preferredRep,
    required double prevWeight,
    double Function(double)? toAbsolute,
  }) =>
      Wes2SetNSolver.choose(
        formula: curve,
        targetE1rm: target,
        weightCandidates: weights,
        repCandidates: reps,
        thisRir: rir,
        preferredRep: preferredRep,
        previousResolvedDisplayWeight: prevWeight,
        toAbsolute: toAbsolute,
      );

  // ───────────────────────────────────────────────────────────────────────────
  // Weight candidate bounds
  // ───────────────────────────────────────────────────────────────────────────
  group('weight candidates', () {
    test('TEST 7 — previous ACTUAL RIR 2.5 gives exactly W0/W-1/W-2', () {
      expect(weightsFor(37.5, 2.5), <double>[32.5, 35.0, 37.5]);
    });

    test('null previous actual RIR gives exactly W0/W-1/W-2', () {
      expect(weightsFor(37.5, null), <double>[32.5, 35.0, 37.5]);
    });

    for (final rir in const [0.0, 1.0, 1.5, 2.0, 2.5]) {
      test('previous actual RIR $rir stays at or below the previous weight',
          () {
        final w = weightsFor(37.5, rir);
        expect(w, <double>[32.5, 35.0, 37.5]);
        expect(w.every((x) => x <= 37.5), isTrue);
      });
    }

    test('TEST 8 — previous ACTUAL RIR 3.0 adds W+1/W+2', () {
      expect(weightsFor(37.5, 3.0), <double>[32.5, 35.0, 37.5, 40.0, 42.5]);
    });

    test('TEST 12 — previous ACTUAL RIR 5.0 keeps heavier candidates', () {
      expect(weightsFor(37.5, 5.0), <double>[32.5, 35.0, 37.5, 40.0, 42.5]);
    });

    test('boundary: 2.5 locked, 2.5000001 unlocked', () {
      expect(Wes2SetNSolver.mayIncrease(2.5), isFalse);
      expect(Wes2SetNSolver.mayIncrease(2.5000001), isTrue);
      expect(Wes2SetNSolver.mayIncrease(null), isFalse);
      expect(weightsFor(37.5, 2.5).contains(40.0), isFalse);
      expect(weightsFor(37.5, 2.5000001).contains(40.0), isTrue);
    });

    test('TEST 13 — off-grid previous weight never snaps upward', () {
      // 38.2 is off-grid. W0 must be 37.5, never 40.
      expect(weightsFor(38.2, null), <double>[32.5, 35.0, 37.5]);
      expect(weightsFor(38.2, null).contains(40.0), isFalse);

      // With an actual RIR above 2.5 the heavier members open from W0 = 37.5.
      expect(weightsFor(38.2, 3.0), <double>[32.5, 35.0, 37.5, 40.0, 42.5]);
    });

    test('TEST 14 — primary 2.5 + secondary 1.25 uses true lattice members',
        () {
      final g = IncrementGrid(primary: 2.5, secondary: 1.25);
      // The lattice is 0, 1.25, 2.5, 3.75 … so the members below 37.5 are
      // 36.25 and 35.0 — NOT 35.0 and 32.5.
      expect(weightsFor(37.5, null, grid: g), <double>[35.0, 36.25, 37.5]);
      expect(weightsFor(37.5, 3.0, grid: g),
          <double>[35.0, 36.25, 37.5, 38.75, 40.0]);

      // Every candidate really is on the lattice.
      for (final w in weightsFor(37.5, 3.0, grid: g)) {
        expect(g.contains(w), isTrue, reason: '$w must be a grid member');
      }
    });

    test('TEST 15 — 280 kg has no ceiling regression', () {
      expect(weightsFor(280.0, null), <double>[275.0, 277.5, 280.0]);
      expect(weightsFor(280.0, 3.0),
          <double>[275.0, 277.5, 280.0, 282.5, 285.0]);
      // The old materialised 100-position list stopped at 247.5.
      expect(weightsFor(280.0, null).every((w) => w > 247.5), isTrue);
    });

    test('candidates clamp gracefully at the bottom of the lattice', () {
      final w = weightsFor(2.5, null);
      expect(w.every((x) => x >= 0), isTrue);
      expect(w.contains(2.5), isTrue);
    });

    test('keepCandidate filter drops non-positive absolute loads', () {
      final w = Wes2SetNSolver.weightCandidates(
        previousResolvedDisplayWeight: 5.0,
        previousActualRir: null,
        grid: grid25,
        keepCandidate: (x) => x > 0,
      );
      expect(w.contains(0.0), isFalse);
      expect(w, <double>[2.5, 5.0]);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Rep candidate bounds
  // ───────────────────────────────────────────────────────────────────────────
  group('rep candidates', () {
    test('TEST 6 — preferred 7 searches exactly 2..12', () {
      expect(Wes2SetNSolver.repCandidates(preferredRep: 7),
          <int>[2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    });

    test('TEST 6 — preferred 3 searches exactly 1..8', () {
      expect(Wes2SetNSolver.repCandidates(preferredRep: 3),
          <int>[1, 2, 3, 4, 5, 6, 7, 8]);
    });

    test('range is exactly +/- 5 and never leaves it', () {
      for (final p in const [1, 2, 5, 8, 12, 20]) {
        final c = Wes2SetNSolver.repCandidates(preferredRep: p);
        expect(c.every((r) => (r - p).abs() <= Wes2SetNSolver.repSpan), isTrue);
        expect(c.every((r) => r >= 1), isTrue);
        expect(c.first, p - 5 < 1 ? 1 : p - 5);
        expect(c.last, p + 5);
      }
      expect(Wes2SetNSolver.repSpan, 5);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Joint search + scoring
  // ───────────────────────────────────────────────────────────────────────────
  group('joint weight x reps search', () {
    // The shoulder-press cascade target: Set 1 resolved 37.5 x 7 @ RIR 2.0,
    // group C raw drop 1.0 gated to 0.8 → target 47.4143.
    final spTarget = _e1rm(37.5, 7, 2.0) - 0.8;

    test('TEST 1 — best pairing is not the old sequential result', () {
      final weights = weightsFor(37.5, null);
      final reps = Wes2SetNSolver.repCandidates(preferredRep: 7);
      final c = choose(
        target: spTarget,
        weights: weights,
        reps: reps,
        rir: 2.0,
        preferredRep: 7,
        prevWeight: 37.5,
      )!;

      // The old solver anchored on 37.5 and chose a rep near 7.
      expect(c.weight, 32.5);
      expect(c.reps, 10);
      expect(c.error, closeTo(0.6143, 0.001));

      // and it genuinely beats the anchored pairing.
      final anchored = (_e1rm(37.5, 7, 2.0) - spTarget).abs();
      expect(c.error, lessThan(anchored));
    });

    test('TEST 2 — no legal candidate has a smaller error (full enumeration)',
        () {
      // Swept across targets, RIRs and previous weights so the property is
      // asserted over the whole space, not one lucky fixture.
      for (final prevActualRir in const <double?>[null, 1.0, 2.5, 3.0, 5.0]) {
        for (final prevW in const [32.5, 37.5, 100.0, 280.0]) {
          for (final preferred in const [3, 7, 12]) {
            for (final rir in const [0.0, 1.0, 2.0, 3.0]) {
              for (final targetShift in const [-6.0, -1.5, 0.0, 2.0, 9.0]) {
                final weights = weightsFor(prevW, prevActualRir);
                final reps =
                    Wes2SetNSolver.repCandidates(preferredRep: preferred);
                final target = _e1rm(prevW, preferred, rir) + targetShift;

                final c = choose(
                  target: target,
                  weights: weights,
                  reps: reps,
                  rir: rir,
                  preferredRep: preferred,
                  prevWeight: prevW,
                )!;
                final ref = _bruteForce(
                  targetE1rm: target,
                  weights: weights,
                  reps: reps,
                  thisRir: rir,
                );

                expect(c.error, lessThanOrEqualTo(ref.error + 1e-9),
                    reason: 'prevW=$prevW prevRir=$prevActualRir '
                        'pref=$preferred rir=$rir shift=$targetShift → '
                        'solver ${c.weight}x${c.reps} err=${c.error} '
                        'vs brute ${ref.weight}x${ref.reps} err=${ref.error}');
                // The chosen pairing must itself be legal.
                expect(weights.contains(c.weight), isTrue);
                expect(reps.contains(c.reps), isTrue);
              }
            }
          }
        }
      }
    });

    test('TEST 3 — lower weight + same reps can win', () {
      // Target IS the E1RM of 35.0 x 7, so that pairing has zero error.
      final target = _e1rm(35.0, 7, 2.0);
      final c = choose(
        target: target,
        weights: weightsFor(37.5, null),
        reps: Wes2SetNSolver.repCandidates(preferredRep: 7),
        rir: 2.0,
        preferredRep: 7,
        prevWeight: 37.5,
      )!;
      expect(c.weight, 35.0);
      expect(c.reps, 7);
      expect(c.error, closeTo(0.0, 1e-9));
    });

    test('TEST 4 — same weight + changed reps can win', () {
      final target = _e1rm(37.5, 9, 2.0);
      final c = choose(
        target: target,
        weights: weightsFor(37.5, null),
        reps: Wes2SetNSolver.repCandidates(preferredRep: 7),
        rir: 2.0,
        preferredRep: 7,
        prevWeight: 37.5,
      )!;
      expect(c.weight, 37.5);
      expect(c.reps, 9);
      expect(c.error, closeTo(0.0, 1e-9));
    });

    test('TEST 5 — lower weight + changed reps can win', () {
      final target = _e1rm(32.5, 10, 2.0);
      final c = choose(
        target: target,
        weights: weightsFor(37.5, null),
        reps: Wes2SetNSolver.repCandidates(preferredRep: 7),
        rir: 2.0,
        preferredRep: 7,
        prevWeight: 37.5,
      )!;
      expect(c.weight, 32.5);
      expect(c.reps, 10);
      expect(c.error, closeTo(0.0, 1e-9));
    });

    test('TEST 9 — a heavier weight wins when previous ACTUAL RIR is 3.0', () {
      final target = _e1rm(40.0, 6, 2.0);
      final c = choose(
        target: target,
        weights: weightsFor(37.5, 3.0),
        reps: Wes2SetNSolver.repCandidates(preferredRep: 7),
        rir: 2.0,
        preferredRep: 7,
        prevWeight: 37.5,
      )!;
      expect(c.weight, 40.0);
      expect(c.reps, 6);
      expect(c.error, closeTo(0.0, 1e-9));
    });

    test('TEST 10 — the same target at previous ACTUAL RIR 2.5 excludes 40',
        () {
      final target = _e1rm(40.0, 6, 2.0); // identical target to TEST 9
      final weights = weightsFor(37.5, 2.5);
      expect(weights.contains(40.0), isFalse);
      expect(weights.contains(42.5), isFalse);

      final c = choose(
        target: target,
        weights: weights,
        reps: Wes2SetNSolver.repCandidates(preferredRep: 7),
        rir: 2.0,
        preferredRep: 7,
        prevWeight: 37.5,
      )!;
      expect(c.weight, lessThanOrEqualTo(37.5));
      // Still the best of what IS legal.
      final ref = _bruteForce(
        targetE1rm: target,
        weights: weights,
        reps: Wes2SetNSolver.repCandidates(preferredRep: 7),
        thisRir: 2.0,
      );
      expect(c.error, closeTo(ref.error, 1e-9));
    });

    test('TEST 11 — a hinted RIR of 3.0 does not unlock heavier weights', () {
      // The solver is only ever given the previous ACTUAL RIR. A hint-only 3.0
      // reaches it as null, so the heavier members never appear.
      final weights = weightsFor(37.5, null);
      expect(weights.contains(40.0), isFalse);
      expect(weights.contains(42.5), isFalse);
      expect(weights, <double>[32.5, 35.0, 37.5]);

      final target = _e1rm(40.0, 6, 2.0);
      final c = choose(
        target: target,
        weights: weights,
        reps: Wes2SetNSolver.repCandidates(preferredRep: 7),
        rir: 2.0,
        preferredRep: 7,
        prevWeight: 37.5,
      )!;
      expect(c.weight, lessThanOrEqualTo(37.5));
    });

    test('constrained reps: only the weight moves', () {
      final target = _e1rm(35.0, 6, 2.0);
      final c = choose(
        target: target,
        weights: weightsFor(37.5, null),
        reps: const <int>[6],
        rir: 2.0,
        preferredRep: 6,
        prevWeight: 37.5,
      )!;
      expect(c.reps, 6);
      expect(c.weight, 35.0);
    });

    test('constrained weight: only the reps move', () {
      final target = _e1rm(42.5, 9, 2.0);
      final c = choose(
        target: target,
        weights: const <double>[42.5],
        reps: Wes2SetNSolver.repCandidates(preferredRep: 7),
        rir: 2.0,
        preferredRep: 7,
        prevWeight: 37.5,
      )!;
      expect(c.weight, 42.5);
      expect(c.reps, 9);
    });

    test('empty candidate lists return null rather than guessing', () {
      expect(
          choose(
              target: 100,
              weights: const <double>[],
              reps: const <int>[5],
              rir: 2,
              preferredRep: 5,
              prevWeight: 37.5),
          isNull);
      expect(
          choose(
              target: 100,
              weights: const <double>[37.5],
              reps: const <int>[],
              rir: 2,
              preferredRep: 5,
              prevWeight: 37.5),
          isNull);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // TEST 32 — deterministic tie behaviour
  // ───────────────────────────────────────────────────────────────────────────
  group('TEST 32 — deterministic ties', () {
    final g = IncrementGrid(primary: 2.5, secondary: 1.25);

    // At RIR 0, E1RM = w * 36 / (37 - r). These pairings are EXACTLY equal:
    //   37.5 x 7  = 37.5 * 36 / 30 = 45.0
    //   36.25 x 8 = 36.25 * 36 / 29 = 45.0
    //   38.75 x 6 = 38.75 * 36 / 31 = 45.0
    const target = 45.0;

    test('the fixture really is an exact tie', () {
      expect(_e1rm(37.5, 7, 0), closeTo(45.0, 1e-9));
      expect(_e1rm(36.25, 8, 0), closeTo(45.0, 1e-9));
      expect(_e1rm(38.75, 6, 0), closeTo(45.0, 1e-9));
    });

    test('tie-break 1 — closest to the preferred rep wins', () {
      final weights = weightsFor(37.5, null, grid: g); // 35, 36.25, 37.5

      final atSeven = choose(
        target: target,
        weights: weights,
        reps: Wes2SetNSolver.repCandidates(preferredRep: 7),
        rir: 0,
        preferredRep: 7,
        prevWeight: 37.5,
      )!;
      expect(atSeven.reps, 7);
      expect(atSeven.weight, 37.5);

      final atEight = choose(
        target: target,
        weights: weights,
        reps: Wes2SetNSolver.repCandidates(preferredRep: 8),
        rir: 0,
        preferredRep: 8,
        prevWeight: 37.5,
      )!;
      expect(atEight.reps, 8);
      expect(atEight.weight, 36.25);
    });

    test('tie-break 3 — equal rep AND weight distance falls to lower reps', () {
      // Previous actual RIR 3.0 puts 38.75 in play alongside 36.25.
      // Against preferred rep 7 both are rep-distance 1 and weight-distance
      // 1.25, so the ladder falls through to the lower rep count.
      final weights = weightsFor(37.5, 3.0, grid: g);
      expect(weights.contains(36.25), isTrue);
      expect(weights.contains(38.75), isTrue);

      final c = choose(
        target: target,
        weights: weights,
        reps: const <int>[6, 8], // exclude 7 so the tie is between 6 and 8
        rir: 0,
        preferredRep: 7,
        prevWeight: 37.5,
      )!;
      expect(c.error, closeTo(0.0, 1e-9));
      expect(c.reps, 6, reason: 'lower rep count breaks the tie');
      expect(c.weight, 38.75);
    });

    test('the live shoulder-press fixture is a real three-way tie', () {
      // Set 1 resolved 37.5 x 7 @ ACTUAL RIR 1.0 → prevE1RM 46.5517, group C
      // raw drop 1.0 (not gated below RIR 1.8) → target 45.5517.
      // Three legal pairings land on EXACTLY 45.0, all err 0.5517:
      //   32.5 x 9, 35.0 x 7, 37.5 x 5.
      // Tie-break 1 (closest to preferred rep 7) picks 35.0 x 7.
      final target = _e1rm(37.5, 7, 1.0) - 1.0;
      expect(target, closeTo(45.5517, 0.0001));
      for (final p in const <(double, int)>[(32.5, 9), (35.0, 7), (37.5, 5)]) {
        expect(_e1rm(p.$1, p.$2, 2.0), closeTo(45.0, 1e-9));
      }

      final weights = weightsFor(37.5, 1.0);
      final reps = Wes2SetNSolver.repCandidates(preferredRep: 7);
      final c = choose(
        target: target,
        weights: weights,
        reps: reps,
        rir: 2.0,
        preferredRep: 7,
        prevWeight: 37.5,
      )!;
      expect(c.weight, 35.0);
      expect(c.reps, 7);
      expect(c.error, closeTo(0.5517, 0.0001));

      // Nothing in the space does better, and order does not decide it.
      final ref = _bruteForce(
          targetE1rm: target, weights: weights, reps: reps, thisRir: 2.0);
      expect(c.error, closeTo(ref.error, 1e-9));
      final rev = choose(
        target: target,
        weights: weights.reversed.toList(),
        reps: reps.reversed.toList(),
        rir: 2.0,
        preferredRep: 7,
        prevWeight: 37.5,
      )!;
      expect(rev.weight, 35.0);
      expect(rev.reps, 7);
    });

    test('heavier candidates do not automatically win at prev ACTUAL RIR 3.0',
        () {
      // Same target, heavier members legal — but they are only CANDIDATES.
      final target = _e1rm(37.5, 7, 1.0) - 1.0;
      final weights = weightsFor(37.5, 3.0);
      expect(weights, <double>[32.5, 35.0, 37.5, 40.0, 42.5]);
      final c = choose(
        target: target,
        weights: weights,
        reps: Wes2SetNSolver.repCandidates(preferredRep: 7),
        rir: 2.0,
        preferredRep: 7,
        prevWeight: 37.5,
      )!;
      expect(c.weight, 35.0, reason: '40/42.5 are legal but not closest');
      expect(c.reps, 7);
    });

    test('candidate ordering never changes the result', () {
      for (final prevRir in const <double?>[null, 3.0]) {
        final weights = weightsFor(37.5, prevRir, grid: g);
        final reps = Wes2SetNSolver.repCandidates(preferredRep: 7);

        for (final t in const [40.0, 45.0, 47.4143, 50.0, 52.5]) {
          final forward = choose(
            target: t,
            weights: weights,
            reps: reps,
            rir: 0,
            preferredRep: 7,
            prevWeight: 37.5,
          )!;
          final reversed = choose(
            target: t,
            weights: weights.reversed.toList(),
            reps: reps.reversed.toList(),
            rir: 0,
            preferredRep: 7,
            prevWeight: 37.5,
          )!;
          expect(reversed.weight, forward.weight, reason: 'target $t');
          expect(reversed.reps, forward.reps, reason: 'target $t');
        }
      }
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // TEST 30 (unit half) — bodyweight units
  // ───────────────────────────────────────────────────────────────────────────
  group('TEST 30 — bodyweight display-added units', () {
    test('bounds are display-added; only scoring converts to absolute', () {
      const bodyweight = 80.0;
      double toAbs(double added) => bodyweight + added;

      // Previous resolved display-added load is +20 kg, so the candidate space
      // sits around 20 — never around 100.
      final weights = Wes2SetNSolver.weightCandidates(
        previousResolvedDisplayWeight: 20.0,
        previousActualRir: null,
        grid: grid25,
        keepCandidate: (w) => toAbs(w) > 0,
      );
      expect(weights, <double>[15.0, 17.5, 20.0]);
      expect(weights.every((w) => w < 30), isTrue);

      // Scoring uses absolute load: target is the E1RM of bodyweight + 17.5.
      final target = _e1rm(toAbs(17.5), 8, 2.0);
      final c = choose(
        target: target,
        weights: weights,
        reps: Wes2SetNSolver.repCandidates(preferredRep: 8),
        rir: 2.0,
        preferredRep: 8,
        prevWeight: 20.0,
        toAbsolute: toAbs,
      )!;

      // Returned in DISPLAY-ADDED units.
      expect(c.weight, 17.5);
      expect(c.reps, 8);
      expect(c.error, closeTo(0.0, 1e-9));
      // and the reported E1RM is the absolute-load one.
      expect(c.e1rm, closeTo(_e1rm(97.5, 8, 2.0), 1e-9));
    });

    test('a zero display-added candidate survives when absolute load is real',
        () {
      double toAbs(double added) => 80.0 + added;
      final weights = Wes2SetNSolver.weightCandidates(
        previousResolvedDisplayWeight: 5.0,
        previousActualRir: null,
        grid: grid25,
        keepCandidate: (w) => toAbs(w) > 0,
      );
      // Bodyweight-only (+0 kg) is a legitimate load here.
      expect(weights, <double>[0.0, 2.5, 5.0]);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // E1RM tolerance: lighter weights when the bounded search misses by > 1.2 kg
  // ───────────────────────────────────────────────────────────────────────────
  group('E1RM tolerance', () {
    /// Every weight the search scored, through the toAbsolute hook.
    late List<double> scored;
    setUp(() => scored = <double>[]);

    Wes2SetNChoice? expand({
      required double target,
      required double prevWeight,
      required List<int> reps,
      double rir = 0,
      int? preferredRep,
      double? prevActualRir,
      IncrementGrid? grid,
      List<double>? weights,
      bool Function(double)? keep,
      double Function(double)? toAbsolute,
    }) =>
        Wes2SetNSolver.chooseExpandingDown(
          formula: curve,
          targetE1rm: target,
          weightCandidates: weights ??
              Wes2SetNSolver.weightCandidates(
                previousResolvedDisplayWeight: prevWeight,
                previousActualRir: prevActualRir,
                grid: grid ?? grid25,
                keepCandidate: keep,
              ),
          repCandidates: reps,
          thisRir: rir,
          preferredRep: preferredRep ?? reps.first,
          previousResolvedDisplayWeight: prevWeight,
          grid: grid ?? grid25,
          keepCandidate: keep,
          toAbsolute: (w) {
            scored.add(w);
            return toAbsolute == null ? w : toAbsolute(w);
          },
        );

    test('one rep at RIR 0 makes E1RM equal the weight (fixture check)', () {
      expect(_e1rm(95, 1, 0), closeTo(95, 1e-9));
    });

    test('the tolerance is one central 1.2 kg constant', () {
      expect(Wes2SetNSolver.e1rmToleranceKg, 1.2);
      expect(Wes2SetNSolver.weightStepsDown, 2, reason: 'bounded search as is');
      expect(Wes2SetNSolver.weightStepsUp, 2, reason: 'bounded search as is');
    });

    test('bench press: 170 x 1 @ 0.5, then 2 reps @ 3.0 → 147.5, not 165', () {
      // Group A drop 5.5 from Set 3's 172.394.
      final double target = _e1rm(170, 1, 0.5) - 5.5;
      expect(target, closeTo(166.8944, 0.0001));

      final Wes2SetNChoice before = choose(
        target: target,
        weights: weightsFor(170, 0.5),
        reps: const <int>[2],
        rir: 3.0,
        preferredRep: 2,
        prevWeight: 170,
      )!;
      expect(before.weight, 165.0);
      expect(before.e1rm, closeTo(185.625, 1e-9));
      expect(before.error, closeTo(18.7306, 0.0001));

      final Wes2SetNChoice after = expand(
        target: target,
        prevWeight: 170,
        prevActualRir: 0.5,
        reps: const <int>[2],
        rir: 3.0,
      )!;
      expect(after.weight, 147.5);
      expect(after.reps, 2);
      expect(after.e1rm, closeTo(165.9375, 1e-9));
      expect(after.error, closeTo(0.9569, 0.0001));

      // 150 is one step heavier and still misses.
      expect((_e1rm(150, 2, 3.0) - target).abs(), closeTo(1.8556, 0.0001));
    });

    test('an error of exactly 1.2 keeps the bounded result', () {
      // 96 misses by 1.2. 94 would be closer (0.8) and must not be tried.
      final IncrementGrid g = IncrementGrid(primary: 2);
      final Wes2SetNChoice c = expand(
          target: 94.8, prevWeight: 100, reps: const <int>[1], grid: g)!;
      expect(c.weight, 96.0);
      expect(c.error, closeTo(1.2, 1e-9));
      expect(scored.every((w) => w >= 96.0), isTrue);
    });

    test('an error just above 1.2 tries the next weight down', () {
      final IncrementGrid g = IncrementGrid(primary: 2);
      final Wes2SetNChoice c = expand(
          target: 94.8 - 1e-6, prevWeight: 100, reps: const <int>[1], grid: g)!;
      expect(c.weight, 94.0);
      expect(c.error, closeTo(0.8, 1e-5));
    });

    test('the first weight within tolerance wins, not the closest one', () {
      // Going down from 98: 91 misses by 1.0 and is accepted. 90 is exact.
      final Wes2SetNChoice c = expand(
        target: 90,
        prevWeight: 100,
        reps: const <int>[1],
        grid: IncrementGrid(primary: 1),
      )!;
      expect(c.weight, 91.0);
      expect(c.error, closeTo(1.0, 1e-9));
    });

    test('at that weight, every rep competes and the best one wins', () {
      // At 20 kg both reps are within tolerance: 1 → 20.0, 2 → 20.571.
      final Wes2SetNChoice c = expand(
        target: 20.4,
        prevWeight: 30,
        reps: const <int>[1, 2],
        grid: IncrementGrid(primary: 2),
      )!;
      expect(c.weight, 20.0);
      expect(c.reps, 2);
      expect(c.error, closeTo(0.1714, 0.0001));
    });

    test('reps and weight both free: they still move together', () {
      // Absolute loads from a chin-up (80 kg + 96.25). The bounded best,
      // 172.5 x 1, misses by 1.2212; 167.5 x 2 is the first within tolerance.
      final double target = _e1rm(176.25, 1, 2.5);
      const List<double> bounded = <double>[170.0, 172.5, 175.0];
      final List<int> reps = Wes2SetNSolver.repCandidates(preferredRep: 1);
      final Wes2SetNChoice before = choose(
        target: target,
        weights: bounded,
        reps: reps,
        rir: 3.0,
        preferredRep: 1,
        prevWeight: 176.25,
      )!;
      expect((before.weight, before.reps), (172.5, 1));
      expect(before.error, closeTo(1.2212, 0.0001));

      final Wes2SetNChoice after = expand(
        target: target,
        prevWeight: 176.25,
        weights: bounded,
        reps: reps,
        rir: 3.0,
        preferredRep: 1,
      )!;
      expect((after.weight, after.reps), (167.5, 2));
      expect(after.error, closeTo(0.9655, 0.0001));
    });

    test('out of reach: the closest weight wins, ties by the usual ladder', () {
      final IncrementGrid g = IncrementGrid(primary: 5); // bounded 90/95/100
      double at(double target) => expand(
              target: target,
              prevWeight: 100,
              reps: const <int>[1],
              grid: g)!
          .weight;
      expect(at(82.0), 80.0, reason: '80 misses by 2, 85 by 3');
      expect(at(82.5), 85.0,
          reason: 'both miss by 2.5; 85 is nearer the previous weight');
      expect(at(88.0), 90.0, reason: 'the bounded 90 is still the closest');
    });

    test('out of reach can mean a much lighter weight for a small gain', () {
      // Specified behaviour, pinned so its size is visible. See the review
      // note in DECISIONS.md (R-1). Group A: 67.5 x 12 @ 1 → target 95.75.
      final double target = _e1rm(67.5, 12, 1) - 5.5;
      final List<int> reps = Wes2SetNSolver.repCandidates(preferredRep: 12);
      final Wes2SetNChoice before = choose(
        target: target,
        weights: weightsFor(67.5, 1),
        reps: reps,
        rir: 0,
        preferredRep: 12,
        prevWeight: 67.5,
      )!;
      expect((before.weight, before.reps), (67.5, 12));
      expect(before.error, closeTo(1.45, 1e-9));

      final Wes2SetNChoice after = expand(
        target: target,
        prevWeight: 67.5,
        prevActualRir: 1,
        reps: reps,
        preferredRep: 12,
      )!;
      expect((after.weight, after.reps), (52.5, 17));
      expect(after.error, closeTo(1.25, 1e-9));
    });

    test('when lighter can only be further away, nothing lighter is tried', () {
      for (final double? prevRir in const <double?>[null, 2.5, 3.0]) {
        scored.clear();
        final List<double> bounded = weightsFor(100, prevRir);
        final Wes2SetNChoice c = expand(
          target: 150,
          prevWeight: 100,
          prevActualRir: prevRir,
          reps: const <int>[1],
        )!;
        expect(c.weight, bounded.last, reason: 'prev RIR $prevRir');
        expect(scored.every((w) => w >= bounded.first), isTrue);
      }
    });

    test('previous actual RIR: the upward limit and its 2.5 gate stay', () {
      // Above reach: up to two members heavier, and only past 2.5.
      double up(double? prevRir) => expand(
              target: 150,
              prevWeight: 100,
              prevActualRir: prevRir,
              reps: const <int>[1])!
          .weight;
      expect(up(2.4), 100.0);
      expect(up(2.5), 100.0);
      expect(up(2.6), 105.0);

      // Below reach: the same expansion whatever the previous RIR.
      for (final double prevRir in const <double>[2.4, 2.5, 2.6]) {
        final Wes2SetNChoice c = expand(
            target: 80,
            prevWeight: 100,
            prevActualRir: prevRir,
            reps: const <int>[1])!;
        expect(c.weight, 80.0, reason: 'prev RIR $prevRir');
      }
    });

    test('non-uniform grid: only true members, never plain subtraction', () {
      // Primary 2.5 + secondary 1.0 → … 92.5, 93.5, 95, 96, 97.5, 98.5, 100.
      final IncrementGrid g = IncrementGrid(primary: 2.5, secondary: 1.0);
      expect(weightsFor(100, null, grid: g), <double>[97.5, 98.5, 100.0]);
      expect(g.contains(96.5), isFalse, reason: '97.5 - 1.0 is not a weight');

      double at(double target) => expand(
              target: target,
              prevWeight: 100,
              reps: const <int>[1],
              grid: g)!
          .weight;
      expect(at(94.0), 95.0, reason: '96 misses by 2; 95 by 1, accepted');
      expect(at(93.6), 93.5, reason: '95 misses by 1.4; 93.5 by 0.1');
      for (double t = 60; t < 97; t += 0.37) {
        expect(g.contains(at(t)), isTrue, reason: 'target $t');
      }
    });

    test('a secondary increment can reach a weight the primary cannot', () {
      // 93.75 exists only with the 1.25 secondary.
      final Wes2SetNChoice c = expand(
        target: 93.0,
        prevWeight: 100,
        reps: const <int>[1],
        grid: IncrementGrid(primary: 2.5, secondary: 1.25),
      )!;
      expect(c.weight, 93.75);
    });

    test('it stops at the lowest legal weight', () {
      // Zero is not a load, so 2.5 is the lightest, though it misses by 1.5.
      final Wes2SetNChoice c = expand(
        target: 1,
        prevWeight: 10,
        reps: const <int>[1],
        keep: (w) => w > 0,
      )!;
      expect(c.weight, 2.5);
      expect(c.error, closeTo(1.5, 1e-9));
    });

    test('bodyweight: steps in added load, scores the total, stops at +0', () {
      double toAbs(double added) => 80.0 + added;
      // 8 reps @ 2 scores total × 4/3. From +40 the target 119 needs 89.25.
      final Wes2SetNChoice c = expand(
        target: 119,
        prevWeight: 40,
        reps: const <int>[8],
        rir: 2,
        keep: (w) => toAbs(w) > 0,
        toAbsolute: toAbs,
      )!;
      expect(c.weight, 10.0, reason: 'added load, not 90');
      expect(c.e1rm, closeTo(120.0, 1e-9));

      // Bodyweight alone is already too heavy: +0 is legal and the closest.
      final Wes2SetNChoice bottom = expand(
        target: 89,
        prevWeight: 10,
        reps: const <int>[8],
        rir: 2,
        keep: (w) => toAbs(w) > 0,
        toAbsolute: toAbs,
      )!;
      expect(bottom.weight, 0.0);
    });

    test('reps Brzycki does not cover never win or end the search early', () {
      // The old curve dropped from 3.0 x load at 25 reps to 1.866 x at 26. No
      // curve does now, but Brzycki stops below 37. At 40 kg, 35 reps (18 x)
      // is exactly 720, with reps on either side that have no estimate.
      for (final List<int> reps in const <List<int>>[
        <int>[35, 36, 37, 38],
        <int>[38, 37, 36, 35],
      ]) {
        final Wes2SetNChoice c = expand(
          target: 720,
          prevWeight: 100,
          reps: reps,
          preferredRep: 35,
          grid: IncrementGrid(primary: 20),
        )!;
        expect((c.weight, c.reps), (40.0, 35));
        expect(c.error, closeTo(0, 1e-9));
      }
      expect(
          expand(target: 720, prevWeight: 100, reps: const <int>[37, 38]),
          isNull,
          reason: 'nothing to suggest, not a made-up pairing');
    });

    test('E1RM is proportional to load, which the shortcuts rely on', () {
      for (final E1rmFormula f in E1rmFormula.values) {
        curve = f;
        for (final double rir in const <double>[-1, 0, 0.5, 3, 10]) {
          for (int r = 1; r <= 45; r++) {
            // Only Brzycki runs out in this range, and only from 37.
            final bool covered =
                f != E1rmFormula.brzycki || math.max(1, r + rir) < 37;
            final double perKg = _e1rm(1, r, rir);
            expect(perKg, covered ? greaterThan(0) : 0,
                reason: '${f.name} $r @ $rir');
            for (final double w in const <double>[2.5, 147.5, 9999]) {
              expect(_e1rm(w, r, rir), closeTo(w * perKg, 1e-6 * w));
            }
          }
        }
      }
    });

    for (final E1rmFormula f in E1rmFormula.values) {
    test('${f.name}: matches a literal weight-by-weight search on every '
        'swept case', () {
      curve = f;
      final Map<ToleranceOutcome, int> seen = <ToleranceOutcome, int>{};
      int mostSteps = 0;
      double bodyweight(double added) => 80.0 + added;
      final List<IncrementGrid> grids = <IncrementGrid>[
        IncrementGrid(primary: 0.5),
        IncrementGrid(primary: 1),
        IncrementGrid(primary: 2.5),
        IncrementGrid(primary: 2.5, secondary: 1.25),
        IncrementGrid(primary: 2.5, secondary: 1.0),
        IncrementGrid(primary: 5),
        IncrementGrid(primary: 20),
      ];
      final List<(List<int>, int)> repSets = <(List<int>, int)>[
        for (final int r in const <int>[1, 2, 8, 20]) (<int>[r], r),
        // 29-39 runs past where Brzycki stops.
        for (final int p in const <int>[1, 7, 22, 34])
          (Wes2SetNSolver.repCandidates(preferredRep: p), p),
      ];

      for (final IncrementGrid g in grids) {
        for (final double prevW in const <double>[20, 38.2, 100, 280]) {
          for (final double? prevRir in const <double?>[null, 3.0]) {
            for (final bool isBw in const <bool>[false, true]) {
              final double Function(double)? toAbs = isBw ? bodyweight : null;
              bool keep(double w) => (isBw ? bodyweight(w) : w) > 0;
              final List<double> bounded = Wes2SetNSolver.weightCandidates(
                previousResolvedDisplayWeight: prevW,
                previousActualRir: prevRir,
                grid: g,
                keepCandidate: keep,
              );
              // A 20 kg grid leaves nothing to search from some weights.
              if (bounded.isEmpty) continue;
              for (final (List<int> reps, int preferred) in repSets) {
                for (final double rir in const <double>[0, 3]) {
                  for (final double factor in const <double>[
                    0.31, 0.77, 0.98, 1.09, 1.9 //
                  ]) {
                    final double target =
                        (isBw ? bodyweight(prevW) : prevW) * factor;
                    final ToleranceReference ref = toleranceReference(
                      formula: f,
                      target: target,
                      bounded: bounded,
                      reps: reps,
                      rir: rir,
                      preferredRep: preferred,
                      prevWeight: prevW,
                      grid: g,
                      keep: keep,
                      toAbs: toAbs,
                    );
                    Wes2SetNChoice run(List<double> w, List<int> r) =>
                        Wes2SetNSolver.chooseExpandingDown(
                          formula: f,
                          targetE1rm: target,
                          weightCandidates: w,
                          repCandidates: r,
                          thisRir: rir,
                          preferredRep: preferred,
                          previousResolvedDisplayWeight: prevW,
                          grid: g,
                          keepCandidate: keep,
                          toAbsolute: toAbs,
                        )!;
                    final Wes2SetNChoice c = run(bounded, reps);
                    final String why = '$g prev=$prevW@$prevRir bw=$isBw '
                        'reps=$reps rir=$rir target=$target → $c vs $ref';
                    expect(c.weight, closeTo(ref.weight, 1e-9), reason: why);
                    expect(c.reps, ref.reps, reason: why);
                    expect(c.weight, lessThanOrEqualTo(bounded.last),
                        reason: why);

                    // Candidate order never decides the result.
                    final Wes2SetNChoice reversed = run(
                        bounded.reversed.toList(), reps.reversed.toList());
                    expect((reversed.weight, reversed.reps),
                        (c.weight, c.reps),
                        reason: why);

                    if (ref.outcome == ToleranceOutcome.boundedKept) {
                      // Not merely close: exactly what choose() returns.
                      final Wes2SetNChoice plain = choose(
                        target: target,
                        weights: bounded,
                        reps: reps,
                        rir: rir,
                        preferredRep: preferred,
                        prevWeight: prevW,
                        toAbsolute: toAbs,
                      )!;
                      expect((c.weight, c.reps, c.e1rm, c.error),
                          (plain.weight, plain.reps, plain.e1rm, plain.error),
                          reason: why);
                    }
                    seen[ref.outcome] = (seen[ref.outcome] ?? 0) + 1;
                    if (ref.outcome == ToleranceOutcome.expanded &&
                        ref.extraSteps > mostSteps) {
                      mostSteps = ref.extraSteps;
                    }
                  }
                }
              }
            }
          }
        }
      }

      // The sweep really exercised every part of the rule.
      for (final ToleranceOutcome o in ToleranceOutcome.values) {
        expect(seen[o] ?? 0, greaterThan(100), reason: '${o.name}: $seen');
      }
      expect(mostSteps, greaterThan(50), reason: 'long expansions covered');
    });
    }

    test('a mistyped load stays cheap and still ends on a valid weight', () {
      // Stepping 2.5 kg at a time from 1e9 would take hundreds of millions of
      // steps. Beyond about 1e10 a single step is too small to register.
      for (final E1rmFormula f in E1rmFormula.values) {
        curve = f;
        for (final double prev in const <double>[1e6, 1e9, 1e12, 1e15]) {
          for (final List<int> reps in <List<int>>[
            const <int>[2],
            Wes2SetNSolver.repCandidates(preferredRep: 1),
          ]) {
            scored.clear();
            final Wes2SetNChoice c = expand(
              target: 9999, // the cascade's own upper limit
              prevWeight: prev,
              reps: reps,
              rir: 3,
              keep: (w) => w > 0,
            )!;
            final String why = '${f.name} $prev $reps → $c';
            if (f == E1rmFormula.brzycki) {
              expect(Wes2SetNSolver.isWithinTolerance(c.error), isTrue,
                  reason: why);
            }
            // The other curves need not land within 1.2 here. Two neighbouring weights are one step apart, so the closest is
            // never further than half a step's E1RM.
            final double half = _e1rm(2.5, reps.reduce(math.max), 3) / 2;
            expect(c.error,
                lessThanOrEqualTo(math.max(1.2, half) + 1e-9),
                reason: why);
            expect(grid25.contains(c.weight), isTrue, reason: why);
            expect(scored.length, lessThan(20000), reason: why);
          }
        }
      }
    });

    test('invalid numbers and empty lists behave exactly as before', () {
      for (final double bad in const <double>[
        double.nan,
        double.infinity,
        double.negativeInfinity,
      ]) {
        scored.clear();
        expand(target: bad, prevWeight: 100, reps: const <int>[1, 2]);
        expect(scored.every((w) => w >= 95), isTrue, reason: 'target $bad');
      }
      expect(
          expand(
              target: 90,
              prevWeight: 100,
              weights: const <double>[],
              reps: const <int>[1]),
          isNull);
      expect(
          expand(
              target: 90,
              prevWeight: 100,
              reps: const <int>[],
              preferredRep: 1),
          isNull);
    });

    // Expected values come from a separate 60-digit reference, which also
    // reproduces every Brzycki number above.
    group('with GoodLift, the default', () {
      setUp(() => curve = E1rmFormula.goodlift);

      test('the solver scores with GoodLift when no formula is given', () {
        final Wes2SetNChoice c = Wes2SetNSolver.choose(
          targetE1rm: 166,
          weightCandidates: const <double>[147.5],
          repCandidates: const <int>[2],
          thisRir: 3,
          preferredRep: 2,
          previousResolvedDisplayWeight: 170,
        )!;
        expect(c.e1rm, closeTo(165.655759, 1e-6));
      });

      test('bench press: still 147.5, now as the closest valid weight', () {
        final double target = _e1rm(170, 1, 0.5) - 5.5;
        expect(target, closeTo(166.893839, 1e-6));
        final Wes2SetNChoice c = expand(
          target: target,
          prevWeight: 170,
          prevActualRir: 0.5,
          reps: const <int>[2],
          rir: 3,
        )!;
        expect((c.weight, c.reps), (147.5, 2));
        expect(c.e1rm, closeTo(165.655759, 1e-6));
        // Nothing on this grid is within 1.2 kg. The tolerance is a target,
        // so the closest weight is still suggested.
        expect(c.error, closeTo(1.238080, 1e-6));
        expect(Wes2SetNSolver.isWithinTolerance(c.error), isFalse);
        expect((_e1rm(150, 2, 3) - target).abs(), closeTo(1.569645, 1e-6));
      });

      test('bench press: a 1.25 kg secondary reaches 148.75, in tolerance',
          () {
        final Wes2SetNChoice c = expand(
          target: _e1rm(170, 1, 0.5) - 5.5,
          prevWeight: 170,
          prevActualRir: 0.5,
          reps: const <int>[2],
          rir: 3,
          grid: IncrementGrid(primary: 2.5, secondary: 1.25),
        )!;
        expect(c.weight, 148.75);
        expect(c.error, closeTo(0.165782, 1e-6));
      });

      test('the R-1 example no longer needs a big weight drop', () {
        final double target = _e1rm(67.5, 12, 1) - 5.5;
        expect(target, closeTo(90.673354, 1e-6));
        final Wes2SetNChoice c = expand(
          target: target,
          prevWeight: 67.5,
          prevActualRir: 1,
          reps: Wes2SetNSolver.repCandidates(preferredRep: 12),
          preferredRep: 12,
        )!;
        expect((c.weight, c.reps), (67.5, 11));
        expect(c.error, closeTo(0.102508, 1e-6));
      });

      test('reps and weight move together', () {
        final Wes2SetNChoice c = choose(
          target: _e1rm(37.5, 7, 2) - 0.8,
          weights: weightsFor(37.5, null),
          reps: Wes2SetNSolver.repCandidates(preferredRep: 7),
          rir: 2,
          preferredRep: 7,
          prevWeight: 37.5,
        )!;
        expect((c.weight, c.reps), (35.0, 9));
        expect(c.error, closeTo(0.351379, 1e-6));
      });
    });
  });
}
