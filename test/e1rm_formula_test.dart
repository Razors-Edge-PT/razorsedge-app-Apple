// The E1RM curves: accuracy, range limits, inverses and the official score.
//
// Expected factors were calculated with 60-digit decimal arithmetic straight
// from each published formula, not copied from this app's output.

import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/e1rm.dart';
import 'package:localtest222/periodization_model_utils.dart';

void main() {
  group('accuracy', () {
    const Map<E1rmFormula, Map<int, double>> factors =
        <E1rmFormula, Map<int, double>>{
      E1rmFormula.goodlift: <int, double>{
        1: 1,
        2: 1.028545952167,
        5: 1.12308989417,
        10: 1.305623296966,
        20: 1.705908134672,
        25: 1.891805812446,
        26: 1.92650343427,
        37: 2.245678061214,
        100: 2.840102812017,
        101: 2.842994502654,
      },
      E1rmFormula.epley: <int, double>{
        1: 1,
        2: 1.066666666667,
        10: 1.333333333333,
        100: 4.333333333333,
      },
      E1rmFormula.brzycki: <int, double>{
        1: 1,
        2: 1.028571428571,
        10: 1.333333333333,
        25: 3,
        36: 36,
      },
      E1rmFormula.wathen: <int, double>{
        1: 1,
        2: 1.051457387356,
        10: 1.347466994817,
        100: 2.04793159574,
      },
    };

    test('every formula matches its independent reference values', () {
      factors.forEach((E1rmFormula f, Map<int, double> byReps) {
        byReps.forEach((int r, double factor) {
          expect(f.estimate(100, r), closeTo(100 * factor, 1e-9),
              reason: '${f.name} at $r');
        });
      });
    });

    test('RIR adds to the reps of every personal formula', () {
      for (final E1rmFormula f in E1rmFormula.values) {
        expect(f.estimate(80, 5, 3), f.estimate(80, 8), reason: f.name);
        expect(f.estimate(80, 5, 2.5), greaterThan(f.estimate(80, 5, 2)!),
            reason: f.name);
      }
    });

    test('Dart and the server give identical doubles', () {
      final Map<String, dynamic> file = jsonDecode(
          File('functions/test/fixtures/e1rm_parity_vectors.json')
              .readAsStringSync()) as Map<String, dynamic>;
      final List<dynamic> cases = file['cases'] as List<dynamic>;
      expect(cases, hasLength(304));
      for (final dynamic c in cases) {
        final List<num> v = (c as List<dynamic>).cast<num>();
        // Bit for bit, not closeTo.
        expect(officialE1rm(v[0], v[1]), v[2].toDouble(), reason: '$v');
      }
    });
  });

  group('range', () {
    test('every curve only rises with reps, and never drops below the load',
        () {
      for (final E1rmFormula f in E1rmFormula.values) {
        for (final double rir in <double>[-1, 0, 0.5, 3, 10]) {
          double previous = 0;
          for (int r = 1; r <= 100 && f.supports(r, rir); r++) {
            final double e = f.estimate(100, r, rir)!;
            expect(e, greaterThanOrEqualTo(previous),
                reason: '${f.name} $r @ $rir');
            expect(e, greaterThanOrEqualTo(100));
            previous = e;
          }
        }
      }
    });

    test('a failed rep (negative RIR) still counts as the load lifted', () {
      for (final E1rmFormula f in E1rmFormula.values) {
        expect(f.supports(1, -1), isTrue, reason: f.name);
        expect(f.estimate(140, 1, -1), 140, reason: f.name);
        expect(f.estimate(140, 5, -1), f.estimate(140, 4), reason: f.name);
      }
    });

    test('Epley and Wathen limit completed reps to 100, not reps + RIR', () {
      for (final E1rmFormula f in <E1rmFormula>[
        E1rmFormula.epley,
        E1rmFormula.wathen
      ]) {
        expect(f.estimate(20, 100, 3), isNotNull, reason: f.name);
        expect(f.estimate(20, 101), isNull, reason: f.name);
      }
      expect(E1rmFormula.epley.estimate(20, 100, 3),
          closeTo(20 * 4.433333333333, 1e-9));
      expect(E1rmFormula.wathen.estimate(20, 100, 3),
          closeTo(20 * 2.048183072568, 1e-9));
    });

    test('Brzycki stops below 37 effective reps, RIR included', () {
      const E1rmFormula f = E1rmFormula.brzycki;
      expect(f.estimate(20, 36), isNotNull);
      expect(f.estimate(20, 37), isNull);
      expect(f.estimate(20, 36, 0.5), isNotNull);
      expect(f.estimate(20, 36, 1), isNull);
      expect(f.estimate(20, 30, 7), isNull);
    });

    test('GoodLift continues above 100 and stays below three times the load',
        () {
      const E1rmFormula f = E1rmFormula.goodlift;
      expect(f.estimate(100, 101)!, greaterThan(f.estimate(100, 100)!));
      expect(f.estimate(100, 1000000)!, lessThan(300));
      expect(f.estimate(100, 1e300), isNotNull);
    });

    test('invalid numbers have no estimate, in either direction', () {
      for (final E1rmFormula f in E1rmFormula.values) {
        for (final double bad in <double>[
          double.nan,
          double.infinity,
          double.negativeInfinity
        ]) {
          expect(f.estimate(bad, 5), isNull);
          expect(f.estimate(100, bad), isNull);
          expect(f.estimate(100, 5, bad), isNull);
          expect(f.weightFor(bad, 5), isNull);
          expect(f.repsFor(bad, 100), isNull);
          expect(f.prescribeReps(bad, 100), isNull);
          expect(f.prescribeReps(120, bad), isNull);
          expect(f.prescribeReps(120, 100, bad), isNull);
        }
        expect(f.estimate(0, 5), isNull);
        expect(f.estimate(-20, 5), isNull);
        expect(f.estimate(100, 0), isNull);
        expect(f.prescribeReps(120, 0), isNull);
      }
    });

    test('unknown stored values are GoodLift', () {
      expect(E1rmFormula.fromStored('brzycki'), E1rmFormula.brzycki);
      for (final Object? v in <Object?>[null, '', 'Brzycki', 'lander', 3]) {
        expect(E1rmFormula.fromStored(v), E1rmFormula.goodlift);
      }
    });
  });

  group('inverses', () {
    test('weight and reps round-trip wherever there is an estimate', () {
      for (final E1rmFormula f in E1rmFormula.values) {
        for (final double rir in <double>[0, 0.5, 3]) {
          for (final int r in <int>[1, 2, 5, 12, 25, 36, 50, 99, 100]) {
            final double? e = f.estimate(85, r, rir);
            if (e == null) continue;
            expect(f.weightFor(e, r, rir), closeTo(85, 1e-9));
            expect(f.repsFor(e, 85, rir), closeTo(r, 1e-6),
                reason: '${f.name} $r @ $rir');
          }
        }
      }
    });

    test('an unreachable target has no exact reps', () {
      expect(E1rmFormula.goodlift.repsFor(300, 100), isNull);
      expect(E1rmFormula.wathen.repsFor(210, 100), isNull);
      expect(E1rmFormula.epley.repsFor(102, 100), isNull);
      for (final E1rmFormula f in E1rmFormula.values) {
        expect(f.repsFor(99, 100), isNull, reason: f.name);
      }
    });

    test('the most reps in range is a supported whole number', () {
      expect(E1rmFormula.goodlift.maxReps(0, 45), 45);
      expect(E1rmFormula.wathen.maxReps(0, 200), 100);
      expect(E1rmFormula.brzycki.maxReps(0, 45), 36);
      expect(E1rmFormula.brzycki.maxReps(0.5, 45), 36);
      expect(E1rmFormula.brzycki.maxReps(1, 45), 35);
      expect(E1rmFormula.brzycki.maxReps(36, 45), isNull);
      expect(E1rmFormula.brzycki.maxReps(double.nan), isNull);
    });
  });

  group('suggested reps stay in range', () {
    test('a target one rep already beats is 1; one out of reach is the most',
        () {
      for (final E1rmFormula f in E1rmFormula.values) {
        for (final double rir in <double>[-1, 0, 0.5, 3]) {
          final double most = f.maxReps(rir, 45)!.toDouble();
          expect(f.prescribeReps(50, 100, rir), 1, reason: f.name);
          expect(f.prescribeReps(1e9, 100, rir), most, reason: f.name);
        }
      }
      expect(E1rmFormula.goodlift.prescribeReps(300, 100), 45);
      expect(E1rmFormula.brzycki.prescribeReps(1e9, 100), 36);
    });

    test('rounded, they are in range and within one rep of the closest', () {
      for (final E1rmFormula f in E1rmFormula.values) {
        for (final double rir in <double>[0, 0.5, 2, 3]) {
          final int most = f.maxReps(rir, 45)!;
          for (double ratio = 0.5; ratio < 4.5; ratio += 0.0137) {
            final double target = 100 * ratio;
            final int got = f.prescribeReps(target, 100, rir)!.round();
            expect(f.supports(got, rir), isTrue);
            expect(got, inInclusiveRange(1, most));
            double miss(int r) => (f.estimate(100, r, rir)! - target).abs();
            final int best = <int>[for (int r = 1; r <= most; r++) r]
                .reduce((int a, int b) => miss(b) < miss(a) ? b : a);
            // The curve bends between two whole reps, so the nearest rep and
            // the nearest E1RM can be neighbours.
            expect((got - best).abs(), lessThanOrEqualTo(1),
                reason: '${f.name} target=$target @ $rir');
          }
        }
      }
    });

    test('the shared inverse keeps its 1 to 45 limits', () {
      double reps(double target, double weight,
              [E1rmFormula f = E1rmFormula.goodlift]) =>
          PeriodizationModelUtils.reverseCalculateReps(
              targetE1RM: target,
              weight: weight,
              baseWeight: weight,
              formula: f);

      expect(reps(90, 100), 1, reason: 'a target below the weight');
      expect(reps(1000, 100), 45, reason: 'a target out of reach');
      expect(reps(10000, 100, E1rmFormula.brzycki), 36,
          reason: '37 reps has no Brzycki estimate');
      expect(reps(double.nan, 100), 0, reason: 'NaN.clamp(1, 45) is 45');
      expect(reps(100, 0), 0);
    });
  });

  test('the official score ignores RIR and personal formulas by design', () {
    // It has no parameter for either, so nothing can pass them in.
    expect(officialE1rm, isA<double Function(num, num)>());
    expect(officialE1rm(100, 5), closeTo(112.308989417, 1e-9));
    expect(officialE1rm(142.5, 1), 142.5);
    expect(officialE1rm(100, 0), 0);
    expect(officialE1rm(0, 5), 0);
    expect(officialE1rm(double.nan, 5), 0);
  });
}
