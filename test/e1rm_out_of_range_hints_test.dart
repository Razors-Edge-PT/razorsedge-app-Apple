// What the app suggests when the athlete's formula cannot score their history
// or their plan. Brzycki has no estimate from 37 effective reps.
//
// The rule: never make up a weight, never hide the plan, and never treat real
// history as no history.

import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/WES2_hint_service.dart';
import 'package:localtest222/WES2_models.dart';
import 'package:localtest222/bb3_hint_service.dart';
import 'package:localtest222/e1rm.dart';
import 'package:localtest222/periodization_model_utils.dart';

import 'support/fixed_formula.dart';

const String _uid = 'u1';
const String _calfId = 'ex_calf';
const String _calfName = 'Standing Calf Raise';
const String _pullId = 'RFyjAjezFs8Rf7CQoaXz'; // Pull-Up (bodyweight)
const String _pullName = 'Pull-Up';
const String _plankId = 'DTkkN5pi05RWQyNYhizQ';
const String _plankName = 'Weighted Plank';

final DateTime _blockStart = DateTime(2026, 1, 5);
final DateTime _day = DateTime(2026, 1, 12);

Map<String, dynamic> _settings(String id, String reps,
        {String? model, String? rir = '2'}) =>
    <String, dynamic>{
      id: <String, dynamic>{
        'periodizationModel': 'Linear, Classic',
        if (model != null) 'progressionModel': model,
        'weeklyFrequency': 1,
        'increments': <String, dynamic>{'primary': 2.5},
        'repTargets': <String, dynamic>{
          for (final String wk in const <String>['week1', 'week2'])
            wk: <String, dynamic>{'instance1': reps},
        },
        'rirPlan': <String, dynamic>{
          for (final String wk in const <String>['week1', 'week2'])
            wk: <String, dynamic>{
              'session1': <String, dynamic>{
                for (int i = 1; i <= 3; i++)
                  'set$i': <String, dynamic>{if (rir != null) 'rir': rir},
              },
            },
        },
      },
    };

void _history(String id, String name, double weight, int reps, double rir,
    {DateTime? date}) {
  PeriodizationModelUtils.applyHistorySnapshot(
    uid: _uid,
    workouts: <Map<String, dynamic>>[
      <String, dynamic>{
        'date': date ?? DateTime(2026, 1, 8),
        'exercises': <Map<String, dynamic>>[
          <String, dynamic>{
            'exerciseId': id,
            'name': name,
            'sets': <Map<String, dynamic>>[
              <String, dynamic>{'weight': weight, 'reps': reps, 'rir': rir},
            ],
          },
        ],
      },
    ],
  );
}

BB3SetHint _bb3(
  String id,
  String name,
  Map<String, dynamic> settings, {
  double? userWeight,
  int? userReps,
  double? userRir,
}) =>
    BB3HintService.getHintsForSet(
      exerciseId: id,
      exerciseName: name,
      fullExerciseSettings: settings,
      weekIndex: 1,
      sessionIndex: 0,
      setIndex: 0,
      blockStartDate: _blockStart,
      blockEndDate: DateTime(2026, 4, 1),
      selectedDate: _day,
      uid: _uid,
      userWeight: userWeight,
      userReps: userReps,
      userRir: userRir,
    );

Wes2SetState _set(int i, {double? w, int? r, double? rir}) => Wes2SetState(
      setIndex: i,
      weight: Wes2FieldState<double>(
          actualValue: w,
          origin: w != null ? FieldOrigin.typed : FieldOrigin.empty),
      reps: Wes2FieldState<int>(
          actualValue: r,
          origin: r != null ? FieldOrigin.typed : FieldOrigin.empty),
      rir: Wes2FieldState<double>(
          actualValue: rir,
          origin: rir != null ? FieldOrigin.typed : FieldOrigin.empty),
    );

List<Wes2SetState> _wes2(String id, String name, Map<String, dynamic> settings,
        List<Wes2SetState> sets) =>
    Wes2HintServiceImpl(
      exerciseSettings: settings,
      blockStartDate: _blockStart,
      blockEndDate: DateTime(2026, 4, 1),
      uid: _uid,
    )
        .resolveRow(
          row: Wes2ExerciseRow(
            exerciseId: id,
            name: name,
            circuitIndex: 0,
            orderIndex: 0,
            setCount: sets.length,
            source: Wes2RowSource.wes2Manual,
            sets: sets,
          ),
          prescriptions: Wes2Prescriptions.none,
          uid: _uid,
          date: _day,
        )
        .sets;

void main() {
  tearDown(() {
    PeriodizationModelUtils.clearHistorySnapshot();
    PeriodizationModelUtils.topSetsByExercise.clear();
  });

  group('Brzycki', () {
    useFormulaForTests(E1rmFormula.brzycki);

    for (final String? model in const <String?>[
      null,
      'Smart Progression',
      'Add Reps',
      'Linear Weight Increase',
    ]) {
      test('a 40-rep plan keeps its reps and RIR but no weight (model: $model)',
          () {
        _history(_calfId, _calfName, 60, 12, 1);
        final Map<String, dynamic> settings =
            _settings(_calfId, '40 x 3', model: model);

        final BB3SetHint bb3 = _bb3(_calfId, _calfName, settings);
        expect(bb3.weightKg, isNull);
        expect(bb3.weightDisplay, '');
        expect(bb3.repsDisplay, '40');
        expect(bb3.rirDisplay, '2');
        expect(bb3.rirValue, 2);

        final Wes2SetState s1 =
            _wes2(_calfId, _calfName, settings, [_set(0), _set(1)]).first;
        expect(s1.weight.hintValue, isNull);
        expect(s1.reps.hintValue, 40);
        expect(s1.rir.hintValue, 2);
      });
    }

    // A planned 0 used to be treated as missing: BB3 and WES2 left it blank,
    // and WES2 worked out some weights at 2 RIR instead.
    test('a 40-rep plan at 0 RIR keeps its 0, in BB3 and on every WES2 set',
        () {
      _history(_calfId, _calfName, 60, 12, 1);
      final Map<String, dynamic> settings =
          _settings(_calfId, '40 x 3', rir: '0');

      final BB3SetHint bb3 = _bb3(_calfId, _calfName, settings);
      expect((bb3.weightKg, bb3.weightDisplay), (null, ''));
      expect((bb3.repsDisplay, bb3.rirDisplay), ('40', '0'));
      expect(bb3.rirValue, 0);

      final Wes2SetState s1 =
          _wes2(_calfId, _calfName, settings, [_set(0), _set(1)]).first;
      expect(s1.weight.hintValue, isNull);
      expect((s1.reps.hintValue, s1.rir.hintValue), (40, 0.0));

      // It still gives way to what was typed.
      expect(_bb3(_calfId, _calfName, settings, userRir: 1).rirValue, isNull);
      expect(_bb3(_calfId, _calfName, settings, userRir: 0).rirDisplay, '');
    });

    test('an entered value is never repeated as a hint', () {
      _history(_calfId, _calfName, 60, 12, 1);
      final Map<String, dynamic> settings = _settings(_calfId, '40 x 3');
      final BB3SetHint reps =
          _bb3(_calfId, _calfName, settings, userReps: 38);
      expect((reps.repsDisplay, reps.rirDisplay), ('', '2'));
      final BB3SetHint rir = _bb3(_calfId, _calfName, settings, userRir: 1);
      expect((rir.repsDisplay, rir.rirDisplay), ('40', ''));
      expect(rir.rirValue, isNull);
    });

    test('a plan in range is solved; entered reps out of range keep the RIR',
        () {
      _history(_calfId, _calfName, 60, 12, 1);
      final Map<String, dynamic> settings = _settings(_calfId, '12 x 3');
      expect(_bb3(_calfId, _calfName, settings).weightKg, greaterThan(0));

      final BB3SetHint over =
          _bb3(_calfId, _calfName, settings, userReps: 40);
      expect(over.weightKg, isNull);
      expect(over.rirDisplay, '2');

      // An entered weight is solved for reps, never past Brzycki's limit.
      final int reps = int.parse(
          _bb3(_calfId, _calfName, settings, userWeight: 2.5).repsDisplay);
      expect(E1rmFormula.brzycki.supports(reps, 2), isTrue);
    });

    test('history it cannot score is not "no history"', () {
      _history(_calfId, _calfName, 60, 40, 1);
      expect(
          PeriodizationModelUtils.resolveTopSetHistory(
              exerciseId: _calfId, exerciseName: _calfName, asOfDate: _day),
          isEmpty);
      double suggested() => PeriodizationModelUtils.getSuggestedWeightFromRep(
          _calfName, 12, 2,
          exerciseId: _calfId, asOfDate: _day);
      expect(suggested(), 0, reason: 'not the generic 5 kg');

      final Wes2SetState s1 = _wes2(_calfId, _calfName,
          _settings(_calfId, '12 x 3'), [_set(0), _set(1)]).first;
      expect(s1.weight.hintValue, isNull);
      expect(s1.reps.hintValue, 12);

      // Only workouts before the day being planned count, as everywhere else.
      _history(_calfId, _calfName, 60, 40, 1, date: _day);
      expect(suggested(), 5, reason: 'nothing came before this day');
      PeriodizationModelUtils.clearHistorySnapshot();
      expect(suggested(), 5, reason: 'genuinely no history');
    });

    test('one set it can score is used, and the rest are left out', () {
      PeriodizationModelUtils.applyHistorySnapshot(
        uid: _uid,
        workouts: <Map<String, dynamic>>[
          <String, dynamic>{
            'date': DateTime(2026, 1, 8),
            'exercises': <Map<String, dynamic>>[
              <String, dynamic>{
                'exerciseId': _calfId,
                'name': _calfName,
                'sets': <Map<String, dynamic>>[
                  <String, dynamic>{'weight': 60.0, 'reps': 40, 'rir': 1.0},
                  <String, dynamic>{'weight': 50.0, 'reps': 12, 'rir': 1.0},
                ],
              },
            ],
          },
        ],
      );
      final Map<String, dynamic> top =
          PeriodizationModelUtils.resolveTopSetHistory(
              exerciseId: _calfId,
              exerciseName: _calfName,
              asOfDate: _day).single;
      expect((top['weight'], top['reps']), (50.0, 12.0));
      expect(
          PeriodizationModelUtils.hasUnscorableHistory(
              exerciseId: _calfId, exerciseName: _calfName, asOfDate: _day),
          isFalse);
    });

    test('a bodyweight lift is not given "bodyweight + 0" instead', () {
      PeriodizationModelUtils.setBodyweightHistory(
        uid: _uid,
        entries: <Map<String, dynamic>>[
          <String, dynamic>{
            'date': DateTime(2026, 1, 1),
            'weight': 80.0,
            'unit': 'kg',
          },
        ],
      );
      addTearDown(() => PeriodizationModelUtils.setBodyweightHistory(
          uid: _uid, entries: const <Map<String, dynamic>>[]));
      // The plan is out of range, so BB3 has no target.
      _history(_pullId, _pullName, 100, 8, 1);
      BB3SetHint hint =
          _bb3(_pullId, _pullName, _settings(_pullId, '40 x 3'));
      expect(hint.weightKg, isNull);
      expect(hint.repsDisplay, '40');

      // The plan is in range but the history is not, so the engine's own
      // target is 0 kg.
      _history(_pullId, _pullName, 100, 40, 1);
      hint = _bb3(_pullId, _pullName, _settings(_pullId, '12 x 3'));
      expect(hint.weightKg, isNull);
      expect(hint.weightDisplay, '');
      expect(hint.repsDisplay, '12');
      expect(hint.rirDisplay, '2');
    });

    test('a set after one it cannot score gets no made-up numbers', () {
      final List<Wes2SetState> sets = _wes2(
          _calfId,
          _calfName,
          _settings(_calfId, '12 x 3'),
          [_set(0, w: 20, r: 40, rir: 1), _set(1)]);
      expect(sets[1].weight.hintValue, isNull);
      expect(sets[1].reps.hintValue, isNull);
    });

    test('an entered weight, reps or RIR is never changed', () {
      final List<Wes2SetState> sets = _wes2(
          _calfId,
          _calfName,
          _settings(_calfId, '12 x 3'),
          [_set(0, w: 60, r: 12, rir: 1), _set(1, w: 42.3, r: 40, rir: 0.5)]);
      expect(sets[1].weight.actualValue, 42.3);
      expect(sets[1].reps.actualValue, 40);
      expect(sets[1].rir.actualValue, 0.5);
    });
  });

  // Reps hold SECONDS on a timed exercise, so a formula's rep limit must
  // never reach them.
  for (final E1rmFormula f in E1rmFormula.values) {
    group('${f.label}: timed sets', () {
      useFormulaForTests(f);

      test('a 120-second set still passes its time and load on', () {
        final List<Wes2SetState> sets = _wes2(
            _plankId,
            _plankName,
            _settings(_plankId, '9 x 3'),
            [_set(0, w: 20, r: 120), _set(1), _set(2)]);
        for (final Wes2SetState s in sets.skip(1)) {
          expect(s.reps.hintValue, 120);
          expect(s.weight.hintValue, 20);
        }
      });

      test('a plan is still shown in seconds', () {
        final Wes2SetState s1 = _wes2(_plankId, _plankName,
            _settings(_plankId, '9 x 3'), [_set(0), _set(1)]).first;
        expect(s1.reps.hintValue, 45);
        expect(s1.rir.hintValue, isNull);
      });
    });
  }

  for (final E1rmFormula formula in E1rmFormula.values) {
    group('a supported plan (${formula.label})', () {
      useFormulaForTests(formula);

      test('at 0 RIR is solved at 0, shown as 0, and the same in WES2', () {
        _history(_calfId, _calfName, 100, 8, 1);
        final Map<String, dynamic> zero =
            _settings(_calfId, '8 x 3', rir: '0');
        final Map<String, dynamic> two = _settings(_calfId, '8 x 3', rir: '2');

        final BB3SetHint bb3 = _bb3(_calfId, _calfName, zero);
        expect((bb3.repsDisplay, bb3.rirDisplay, bb3.rirValue), ('7', '0', 0.0));
        final BB3SetHint atTwo = _bb3(_calfId, _calfName, two);
        expect((atTwo.repsDisplay, atTwo.rirDisplay, atTwo.rirValue),
            ('7', '2', 2.0));
        // The reps alone can't tell them apart, so the weight must.
        expect(bb3.weightKg, greaterThan(atTwo.weightKg!),
            reason: 'nothing is left in reserve, so more can be lifted');

        // WES2 agrees, on every set.
        final List<Wes2SetState> sets =
            _wes2(_calfId, _calfName, zero, [_set(0), _set(1), _set(2)]);
        expect(sets.first.weight.hintValue, bb3.weightKg);
        for (final Wes2SetState s in sets) {
          expect(s.rir.hintValue, 0.0, reason: 'set ${s.setIndex}');
          expect(s.weight.hintValue, greaterThan(0));
          expect(s.reps.hintValue, greaterThan(0));
        }
      });

      test('with reps entered, WES2 solves the weight at 0 RIR, not 2', () {
        _history(_calfId, _calfName, 100, 8, 1);
        double weight(String rir) => _wes2(
              _calfId,
              _calfName,
              _settings(_calfId, '8 x 3', rir: rir),
              [_set(0, r: 6)],
            ).first.weight.hintValue!;
        expect(weight('0'), greaterThan(weight('1')));
        expect(weight('1'), greaterThan(weight('2')));
      });

      test('a negative RIR is kept, and a missing one is still 1', () {
        _history(_calfId, _calfName, 100, 8, 1);
        for (final (String? rir, double value, String text)
            in const <(String?, double, String)>[
          ('-1', -1, '-1'),
          ('0', 0, '0'),
          ('0.5', 0.5, '0.5'),
          (null, 1, '1'),
          ('', 1, '1'),
        ]) {
          final Map<String, dynamic> settings =
              _settings(_calfId, '8 x 3', rir: rir);
          final BB3SetHint bb3 = _bb3(_calfId, _calfName, settings);
          expect((bb3.rirValue, bb3.rirDisplay), (value, text), reason: '$rir');
          expect(bb3.weightKg, greaterThan(0));
          for (final Wes2SetState s
              in _wes2(_calfId, _calfName, settings, [_set(0), _set(1)])) {
            expect(s.rir.hintValue, value, reason: '$rir, set ${s.setIndex}');
          }
        }
      });

      test('entered values never change at 0 RIR', () {
        _history(_calfId, _calfName, 100, 8, 1);
        final Wes2SetState s = _wes2(
          _calfId,
          _calfName,
          _settings(_calfId, '8 x 3', rir: '0'),
          [_set(0, w: 90, r: 10, rir: 3)],
        ).first;
        expect((s.weight.actualValue, s.reps.actualValue, s.rir.actualValue),
            (90, 10, 3));
      });
    });
  }

  group('a timed exercise', () {
    useFormulaForTests(E1rmFormula.goodlift);

    test('still hides RIR in WES2, even when 0 is planned', () {
      final Map<String, dynamic> settings =
          _settings(_plankId, '6 x 3', rir: '0');
      for (final Wes2SetState s in _wes2(
          _plankId, _plankName, settings, [_set(0), _set(1)])) {
        expect(s.rir.hintValue, isNull);
      }
    });
  });
}
