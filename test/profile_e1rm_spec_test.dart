import 'dart:io';
import 'dart:convert';
import 'package:localtest222/e1rm.dart';

import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/periodization_model_utils.dart';
import 'package:localtest222/profile/core/e1rm_spec.dart';
import 'package:localtest222/profile/core/showcase_reducer.dart';

/// The E1RM curve exists in three places: this Dart spec, the Cloud Functions
/// mirror, and the app's long-standing PeriodizationModelUtils. These cases pin
/// all three to the same numbers so they cannot drift apart silently.
void main() {
  group('the curve', () {
    test('one repetition is the weight itself, exactly', () {
      expect(showcaseE1rm(180, 1), 180);
      expect(showcaseE1rm(2.5, 1), 2.5);
      expect(showcaseE1rm(147.5, 1), 147.5);
    });

    test('all 100 repetitions match the shared official score fixture', () {
      final factors = jsonDecode(File('functions/test/fixtures/goodlift_multipliers.json').readAsStringSync()) as List;
      expect(factors.length, 100);
      for (int i = 0; i < factors.length; i++) {
        expect(showcaseE1rm(100, i + 1), closeTo(100 * factors[i], 1e-10));
      }
    });

    test('personal curves round trip fractional RIR and reject unsupported sets', () {
      for (final f in E1rmFormula.values) {
        for (final r in [1, 2, 5, 25, 36, 37, 50, 100]) {
          for (final rir in [0.0, 0.5, 3.0]) {
            final estimate = f.estimate(85, r, rir);
            if (!f.supports(r, rir)) {
              expect(estimate, isNull);
              continue;
            }
            expect(f.weightFor(estimate!, r, rir), closeTo(85, 1e-9));
            expect(f.repsFor(estimate, 85, rir), closeTo(r, 1e-8));
          }
        }
      }
      expect(E1rmFormula.brzycki.estimate(100, 36, 1), isNull);
      expect(E1rmFormula.goodlift.estimate(100, 100, 2)!, greaterThan(showcaseE1rm(100, 100)));
      expect(E1rmFormula.goodlift.repsFor(300, 100), isNull);
    });

    test('invalid input yields zero rather than a nonsense record', () {
      expect(showcaseE1rm(0, 5), 0);
      expect(showcaseE1rm(100, 0), 0);
      expect(showcaseE1rm(-100, 5), 0);
      expect(showcaseE1rm(double.nan, 5), 0);
      expect(showcaseE1rm(100, double.infinity), 0);
    });
  });

  group('RIR independence', () {
    test('RIR is never added to repetitions', () {
      // If RIR leaked in, 100x5 @ RIR 3 would be computed as 100x8.
      expect(showcaseE1rm(100, 5), isNot(closeTo(showcaseE1rm(100, 8), 1e-9)));
      expect(showcaseE1rm(100, 5), closeTo(112.30898941695725, 1e-9));
    });

    test('the reducer produces identical records whatever the RIR says', () {
      Map<String, Object?> day(num? rir) => <String, Object?>{
            'exercises': <Object?>[
              <String, Object?>{
                'exerciseId': 'AmfUWbF1DH3I7qPAdh5k',
                'name': 'Bench Press, Barbell',
                'sets': <Object?>[
                  <String, Object?>{'weight': 100, 'reps': 5, 'rir': rir},
                ],
              },
            ],
          };

      final List<double> e1rms = <num?>[null, 0, 1, 4, 10]
          .map((num? rir) => buildShowcase(<String, Object?>{
                '2026-01-01': day(rir),
              }).forSlot('bench').bestE1rm!.e1rm)
          .toList();

      expect(e1rms.toSet(), hasLength(1),
          reason: 'RIR must not change a record in any way');
      expect(e1rms.first, closeTo(112.30898941695725, 1e-9));
    });
  });

  group('cross-implementation pins', () {
    test('matches PeriodizationModelUtils with RIR forced to zero', () {
      // The app's existing calculator is what every other screen uses. The
      // showcase must agree with it, or one lift would read differently in two
      // places in the same app.
      for (final List<num> c in <List<num>>[
        <num>[180, 1],
        <num>[180, 2],
        <num>[100, 5],
        <num>[60, 10],
        <num>[50, 25],
        <num>[50, 26],
        <num>[40, 30],
      ]) {
        expect(
          showcaseE1rm(c[0], c[1]),
          closeTo(
            PeriodizationModelUtils.calculateE1RM(
                c[0].toDouble(), c[1].toDouble(), 0.0),
            1e-9,
          ),
          reason: '${c[0]}kg x ${c[1]}',
        );
      }
    });

  });

  group('formula versioning', () {
    test('every record carries the formula version it was computed under', () {
      final showcase = buildShowcase(<String, Object?>{
        '2026-01-01': <String, Object?>{
          'exercises': <Object?>[
            <String, Object?>{
              'exerciseId': 'AmfUWbF1DH3I7qPAdh5k',
              'sets': <Object?>[
                <String, Object?>{'weight': 100, 'reps': 5},
              ],
            },
          ],
        },
      });
      expect(showcase.forSlot('bench').bestE1rm!.formulaVersion,
          kE1rmFormulaVersion);
      expect(showcase.formulaVersion, kE1rmFormulaVersion);
    });
  });
}
