// BB3 and bodyweight exercises. The athlete types and sees the ADDED load, but
// hints and comparisons use the TOTAL load, exactly as in WES2 and the history.

import 'package:fake_cloud_firestore/fake_cloud_firestore.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/WES2_hint_service.dart';
import 'package:localtest222/WES2_models.dart';
import 'package:localtest222/bb3_day_panel.dart';
import 'package:localtest222/bb3_hint_service.dart';
import 'package:localtest222/bb3_models.dart';
import 'package:localtest222/e1rm.dart';
import 'package:localtest222/periodization_model_utils.dart';
import 'package:localtest222/units/exercise_unit_registry.dart';

import 'support/fixed_formula.dart';
import 'support/set_e1rm_cases.dart';

const String _uid = 'athlete';
const String _pullId = 'RFyjAjezFs8Rf7CQoaXz'; // Pull-Up (bodyweight)
const String _pullName = 'Pull-Up';
const String _benchId = 'ex_bench';
const String _benchName = 'Bench Press';

final DateTime _blockStart = DateTime(2026, 1, 5);
final DateTime _blockEnd = DateTime(2026, 4, 1);
final DateTime _day = DateTime(2026, 1, 12);

void _weighIn(DateTime date, double kg) =>
    PeriodizationModelUtils.setBodyweightHistory(
      uid: _uid,
      entries: <Map<String, dynamic>>[
        <String, dynamic>{'date': date, 'weight': kg, 'unit': 'kg'},
      ],
    );

Map<String, dynamic> _settings(String id) => <String, dynamic>{
      id: <String, dynamic>{
        'periodizationModel': 'Linear, Classic',
        'weeklyFrequency': 1,
        'increments': <String, dynamic>{'primary': 2.5},
        'repTargets': <String, dynamic>{
          for (final String wk in const <String>['week1', 'week2'])
            wk: <String, dynamic>{'instance1': '5 x 3'},
        },
        'rirPlan': <String, dynamic>{
          for (final String wk in const <String>['week1', 'week2'])
            wk: <String, dynamic>{
              'session1': <String, dynamic>{
                for (int i = 1; i <= 3; i++)
                  'set$i': <String, dynamic>{'rir': '0'},
              },
            },
        },
      },
    };

void _history(String id, String name, List<Map<String, dynamic>> sets,
        {DateTime? date}) =>
    PeriodizationModelUtils.applyHistorySnapshot(
      uid: _uid,
      workouts: <Map<String, dynamic>>[
        <String, dynamic>{
          'date': date ?? DateTime(2026, 1, 8),
          'exercises': <Map<String, dynamic>>[
            <String, dynamic>{'exerciseId': id, 'name': name, 'sets': sets},
          ],
        },
      ],
    );

/// A WES2 set stores the added load. Only WES2 writes `setIndex`.
Map<String, dynamic> _wes2Set(int i, num added, int reps, [num rir = 0]) =>
    <String, dynamic>{
      'setIndex': i, 'weight': added, 'reps': reps, 'rir': rir,
    };

/// The old screen stored the total load.
Map<String, dynamic> _oldSet(num total, int reps) =>
    <String, dynamic>{'weight': total, 'reps': reps, 'rir': 0};

/// The reps WES2 suggests for set 1 when [added] is entered.
int? _wes2Reps(String id, String name, double added) => Wes2HintServiceImpl(
      exerciseSettings: _settings(id),
      blockStartDate: _blockStart,
      blockEndDate: _blockEnd,
      uid: _uid,
    )
        .resolveRow(
          row: Wes2ExerciseRow(
            exerciseId: id,
            name: name,
            circuitIndex: 0,
            orderIndex: 0,
            setCount: 1,
            source: Wes2RowSource.wes2Manual,
            sets: <Wes2SetState>[
              Wes2SetState(
                setIndex: 0,
                weight: Wes2FieldState<double>(
                    actualValue: added, origin: FieldOrigin.typed),
              ),
            ],
          ),
          prescriptions: Wes2Prescriptions.none,
          uid: _uid,
          date: _day,
        )
        .sets
        .first
        .reps
        .hintValue;

int? _top(List<Map<String, dynamic>?> sets,
        {String id = _pullId, String name = _pullName, DateTime? date}) =>
    BB3HintService.topSetIndex(
      uid: _uid,
      exerciseId: id,
      exerciseName: name,
      date: date ?? _day,
      sets: sets,
    );

void main() {
  setUp(() {
    ExerciseUnitRegistry.shared =
        ExerciseUnitRegistry(firestore: FakeFirebaseFirestore());
  });
  tearDown(() {
    PeriodizationModelUtils.clearHistorySnapshot();
    PeriodizationModelUtils.topSetsByExercise.clear();
    PeriodizationModelUtils.setBodyweightHistory(
        uid: _uid, entries: const <Map<String, dynamic>>[]);
  });

  Future<void> pumpPanel(
    WidgetTester tester, {
    required String id,
    required String name,
    int setCount = 1,
    List<Map<String, dynamic>> completed = const <Map<String, dynamic>>[],
  }) async {
    tester.view.physicalSize = const Size(1200, 2000);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: SingleChildScrollView(
          child: BB3DayPanel(
            key: UniqueKey(),
            dayIndex: 0,
            date: _day,
            plannedExercises: <BB3Exercise>[
              BB3Exercise(
                exerciseId: id,
                name: name,
                circuitIndex: 0,
                orderIndex: 0,
                sets: List<BB3Set>.generate(setCount, (_) => const BB3Set()),
              ),
            ],
            completedExercises: completed,
            blockSettings: BB3BlockSettings(
              blockId: 'block',
              startDate: _blockStart,
              endDate: _blockEnd,
              exerciseSettings: _settings(id),
            ),
            weekIndex: 1,
            sessionIndex: 0,
            uid: _uid,
            allExercises: const <Map<String, dynamic>>[],
            templates: const [],
            onSave: (_, __) async {},
            onDrop: (_, __, ___) {},
            onMoveAllToNextDay: (_) {},
            isInsideBlock: true,
          ),
        ),
      ),
    ));
    await tester.pump();
  }

  /// Every text the collapsed row shows, including field hints and values.
  List<String> shown(WidgetTester tester) => <String>[
        for (final Text t in tester.widgetList<Text>(find.byType(Text)))
          if (t.data != null) t.data!,
        for (final TextField f
            in tester.widgetList<TextField>(find.byType(TextField))) ...<String>[
          f.controller?.text ?? '',
          f.decoration?.hintText ?? '',
        ],
      ];

  group('the reps for an entered weight', () {
    useFormulaForTests(E1rmFormula.goodlift);

    // The reviewer's example: an 80 kg athlete, +20 kg, and 100 kg x 5 to
    // match. Solving it on 20 kg gave 45 reps.
    testWidgets('the real panel solves +20 kg as 100 kg',
        (WidgetTester tester) async {
      _weighIn(DateTime(2026, 1, 1), 80);
      _history(_pullId, _pullName,
          <Map<String, dynamic>>[_wes2Set(0, 20, 5)]);
      await pumpPanel(tester, id: _pullId, name: _pullName);
      await tester.enterText(find.byType(TextField).first, '20');
      await tester.pump();
      final int? expected = _wes2Reps(_pullId, _pullName, 20);
      expect(expected, inInclusiveRange(5, 6), reason: 'a normal progression');
      expect(shown(tester), contains('$expected'));
      expect(shown(tester), isNot(contains('45')));
      expect(
          tester
              .widget<TextField>(find.byType(TextField).first)
              .controller!
              .text,
          '20',
          reason: 'what was typed never changes');
    });

    testWidgets('+0, +10 and +20 kg all agree with WES2',
        (WidgetTester tester) async {
      _weighIn(DateTime(2026, 1, 1), 80);
      _history(_pullId, _pullName,
          <Map<String, dynamic>>[_wes2Set(0, 20, 5)]);
      int? last;
      for (final double added in const <double>[20, 10, 0]) {
        await pumpPanel(tester, id: _pullId, name: _pullName);
        await tester.enterText(
            find.byType(TextField).first, added.toStringAsFixed(0));
        await tester.pump();
        final int? expected = _wes2Reps(_pullId, _pullName, added);
        expect(shown(tester), contains('$expected'), reason: '+$added');
        if (last != null) expect(expected, greaterThan(last));
        last = expected;
      }
    });

    testWidgets('an ordinary lift is not changed', (WidgetTester tester) async {
      _weighIn(DateTime(2026, 1, 1), 80);
      _history(_benchId, _benchName,
          <Map<String, dynamic>>[_wes2Set(0, 100, 5)]);
      await pumpPanel(tester, id: _benchId, name: _benchName);
      await tester.enterText(find.byType(TextField).first, '90');
      await tester.pump();
      final int? expected = _wes2Reps(_benchId, _benchName, 90);
      expect(expected, inInclusiveRange(7, 10));
      expect(shown(tester), contains('$expected'));
    });

    test('the target of 100 kg x 5 needs exactly 5 reps at +20 kg', () {
      _weighIn(DateTime(2026, 1, 1), 80);
      final double target = E1rmFormula.goodlift.estimate(100, 5, 0)!;
      double repsAt(double load) =>
          PeriodizationModelUtils.reverseCalculateReps(
            targetE1RM: target,
            weight: load,
            baseWeight: load,
            rir: 0,
            formula: E1rmFormula.goodlift,
          );
      final double total = PeriodizationModelUtils.toAbsoluteWeight(
        uid: _uid,
        displayAddedKg: 20,
        exerciseId: _pullId,
        exerciseName: _pullName,
        asOfDate: _day,
      );
      expect(total, 100);
      expect(repsAt(total).round(), 5);
      expect(repsAt(20).round(), 45, reason: 'what the panel used to solve');
    });
  });

  group('the best completed set', () {
    useFormulaForTests(E1rmFormula.goodlift);

    /// Checks the choice against the history index, which WES2's hints use.
    void expectTop(List<Map<String, dynamic>> sets, int? expected,
        {String id = _pullId, String name = _pullName, double? total}) {
      expect(_top(sets, id: id, name: name), expected);
      _history(id, name, sets, date: _day);
      final List<Map<String, dynamic>> history =
          PeriodizationModelUtils.resolveTopSetHistory(
        exerciseId: id,
        exerciseName: name,
        asOfDate: _day.add(const Duration(days: 1)),
      );
      if (expected == null) {
        expect(history, isEmpty);
      } else {
        expect(history.single['reps'], sets[expected]['reps']);
        expect(history.single['weight'], total);
      }
    }

    test('+0 kg can be the best set', () {
      _weighIn(DateTime(2026, 1, 1), 80);
      expectTop(<Map<String, dynamic>>[
        _wes2Set(0, 20, 5),
        _wes2Set(1, 0, 15),
      ], 1, total: 80);
    });

    test('added and total loads are compared fairly', () {
      _weighIn(DateTime(2026, 1, 1), 80);
      expectTop(<Map<String, dynamic>>[_oldSet(95, 5), _wes2Set(0, 20, 5)], 1,
          total: 100);
      expectTop(<Map<String, dynamic>>[_wes2Set(0, 10, 5), _oldSet(95, 5)], 1,
          total: 95);
    });

    test('an assisted total below bodyweight still counts', () {
      _weighIn(DateTime(2026, 1, 1), 80);
      expectTop(<Map<String, dynamic>>[_oldSet(60, 10)], 0, total: 60);
      expectTop(<Map<String, dynamic>>[_oldSet(60, 10), _wes2Set(1, 0, 8)], 1,
          total: 80);
    });

    test('a set with no weigh-in on or before that day is never guessed', () {
      expectTop(<Map<String, dynamic>>[_wes2Set(0, 20, 5)], null);
      _weighIn(_day.add(const Duration(days: 3)), 80); // too late
      expectTop(<Map<String, dynamic>>[_wes2Set(0, 20, 5)], null);
      expectTop(<Map<String, dynamic>>[_wes2Set(0, 20, 5), _oldSet(70, 5)], 1,
          total: 70);
    });

    test('an ordinary lift is compared as stored, and 0 kg is not a set', () {
      _weighIn(DateTime(2026, 1, 1), 80);
      expectTop(<Map<String, dynamic>>[
        _wes2Set(0, 0, 30),
        _wes2Set(1, 100, 5),
        _wes2Set(2, 90, 6),
      ], 1, id: _benchId, name: _benchName, total: 100);
      expect(_top(const <Map<String, dynamic>?>[null]), isNull);
    });
  });

  group('a formula that cannot score a set', () {
    useFormulaForTests(E1rmFormula.brzycki);

    test('leaves that set out, as the history does', () {
      _weighIn(DateTime(2026, 1, 1), 80);
      expect(_top(<Map<String, dynamic>>[_wes2Set(0, 0, 40)]), isNull);
      expect(
          _top(<Map<String, dynamic>>[
            _wes2Set(0, 0, 40),
            _wes2Set(1, 5, 5),
          ]),
          1);
    });
  });

  // CR07: the E1RM must come from the same load as the choice of best set.
  group('the E1RM cell', () {
    useFormulaForTests(E1rmFormula.goodlift);

    String cell(WidgetTester tester, String id, [int set = 0]) => tester
        .widget<Text>(find.byKey(ValueKey<String>('bb3-e1rm-$id-$set')))
        .data!;

    Future<void> expand(WidgetTester tester) async {
      await tester.tap(find.byIcon(Icons.expand_more));
      await tester.pumpAndSettle();
    }

    String text(double kg) =>
        kg == kg.truncateToDouble() ? '${kg.toInt()}' : kg.toStringAsFixed(1);

    for (final SetE1rmCase c in kSetE1rmCases) {
      final String id = c.ordinary ? _benchId : _pullId;
      final String name = c.ordinary ? _benchName : _pullName;
      final String expected = c.e1rmKg == null ? '—' : text(c.e1rmKg!);
      void weighIn() {
        if (c.bodyweightKg != null) {
          _weighIn(DateTime(2026, 1, 1), c.bodyweightKg!);
        } else {
          _weighIn(_day.add(const Duration(days: 1)), 80); // too late to use
        }
      }

      testWidgets('$c: saved, collapsed and expanded',
          (WidgetTester tester) async {
        weighIn();
        await pumpPanel(tester, id: id, name: name, completed: [
          <String, dynamic>{
            'exerciseId': id,
            'name': name,
            'sets': <Map<String, dynamic>>[c.set],
          },
        ]);
        final String stored = text((c.set['weight'] as num).toDouble());
        expect(cell(tester, id), expected);
        expect(shown(tester), contains(stored), reason: 'as it was saved');
        await expand(tester);
        expect(cell(tester, id), expected);
        expect(shown(tester), contains(stored));
      });

      if (!c.canBeTyped) continue;
      testWidgets('$c: typed, collapsed and expanded',
          (WidgetTester tester) async {
        weighIn();
        await pumpPanel(tester, id: id, name: name);
        final String typed = text((c.set['weight'] as num).toDouble());
        void expectTyped() {
          for (final (int i, String value) in <(int, String)>[
            (0, typed),
            (1, '1'),
            (2, '0'),
          ]) {
            expect(
                tester
                    .widget<TextField>(find.byType(TextField).at(i))
                    .controller!
                    .text,
                value,
                reason: 'what was typed never changes');
          }
        }

        await tester.enterText(find.byType(TextField).at(0), typed);
        await tester.enterText(find.byType(TextField).at(1), '1');
        await tester.enterText(find.byType(TextField).at(2), '0');
        await tester.pump();
        expect(cell(tester, id), expected);
        expectTyped();
        await expand(tester);
        expect(cell(tester, id), expected);
        expectTyped();
      });
    }

    testWidgets('matches the chosen best set, whichever screen saved each one',
        (WidgetTester tester) async {
      _weighIn(DateTime(2026, 1, 1), 80);
      final List<Map<String, dynamic>> sets = <Map<String, dynamic>>[
        _oldSet(95, 1), // the largest number, but not the heaviest load
        _wes2Set(1, 0, 1),
        _wes2Set(2, 20, 1),
      ];
      await pumpPanel(tester,
          id: _pullId,
          name: _pullName,
          setCount: 3,
          completed: <Map<String, dynamic>>[
            <String, dynamic>{
              'exerciseId': _pullId, 'name': _pullName, 'sets': sets,
            },
          ]);
      expect(_top(sets), 2);
      expect(cell(tester, _pullId, 2), '100');
      expect(shown(tester), contains('20'));
      expect(shown(tester), isNot(contains('95')));
      await expand(tester);
      expect(<String>[for (int i = 0; i < 3; i++) cell(tester, _pullId, i)],
          <String>['95', '80', '100']);
    });

    testWidgets('of a suggestion uses its total load',
        (WidgetTester tester) async {
      _weighIn(DateTime(2026, 1, 1), 80);
      _history(_pullId, _pullName,
          <Map<String, dynamic>>[_wes2Set(0, 20, 5)]);
      await pumpPanel(tester, id: _pullId, name: _pullName);
      String hint(int i) => tester
          .widget<TextField>(find.byType(TextField).at(i))
          .decoration!
          .hintText!;
      final double added = double.parse(hint(0));
      expect(added, inInclusiveRange(15, 30), reason: 'the added load');
      expect(hint(2), '0');
      final double e1rm = E1rmFormula.goodlift
          .estimate(80 + added, double.parse(hint(1)), 0)!;
      expect(double.parse(cell(tester, _pullId)), closeTo(e1rm, 0.01));
    });

    // Old totals give a target, but not the bodyweight to turn it into an added
    // load. It used to assume 80 kg.
    testWidgets('with no weigh-in, nothing is worked out from a guess',
        (WidgetTester tester) async {
      _history(_pullId, _pullName, <Map<String, dynamic>>[_oldSet(100, 5)]);
      expect(
          PeriodizationModelUtils.resolveTopSetHistory(
            exerciseId: _pullId,
            exerciseName: _pullName,
            asOfDate: _day,
          ).single['weight'],
          100,
          reason: 'there is a target');
      String hint(int i) =>
          tester
              .widget<TextField>(find.byType(TextField).at(i))
              .decoration!
              .hintText ??
          '';

      _weighIn(DateTime(2026, 1, 1), 80);
      await pumpPanel(tester, id: _pullId, name: _pullName, setCount: 2);
      expect(double.parse(hint(0)), greaterThan(0), reason: 'with a weigh-in');
      final String plannedReps = hint(1);
      await tester.enterText(find.byType(TextField).first, '0');
      await tester.pump();
      expect(hint(1), isNot(plannedReps), reason: 'solved for +0 kg');

      PeriodizationModelUtils.setBodyweightHistory(
          uid: _uid, entries: const <Map<String, dynamic>>[]);
      await pumpPanel(tester, id: _pullId, name: _pullName, setCount: 2);
      expect(double.tryParse(hint(0)), isNull, reason: 'no weight');
      expect((hint(1), hint(2)), (plannedReps, '0'),
          reason: 'the plan still stands');
      expect(cell(tester, _pullId), '');
      await tester.enterText(find.byType(TextField).first, '20');
      await tester.pump();
      expect(hint(1), plannedReps, reason: 'not solved from a guess');
      expect(cell(tester, _pullId), '—');
      expect(
          tester
              .widget<TextField>(find.byType(TextField).first)
              .controller!
              .text,
          '20');

      // Nor on the sets after it.
      await expand(tester);
      final List<TextField> fields =
          tester.widgetList<TextField>(find.byType(TextField)).toList();
      expect(
          fields.where((TextField f) =>
              f.controller!.text.isEmpty &&
              f.decoration!.hintText == plannedReps),
          hasLength(2));
      expect(cell(tester, _pullId, 1), '');
    });
  });

  group('the collapsed completed row', () {
    useFormulaForTests(E1rmFormula.goodlift);

    Map<String, dynamic> done(List<Map<String, dynamic>> sets) =>
        <String, dynamic>{
          'exerciseId': _pullId,
          'name': _pullName,
          'sets': sets,
        };

    testWidgets('shows the best set by total load, with its stored values',
        (WidgetTester tester) async {
      _weighIn(DateTime(2026, 1, 1), 80);
      await pumpPanel(tester,
          id: _pullId,
          name: _pullName,
          setCount: 2,
          completed: <Map<String, dynamic>>[
            done(<Map<String, dynamic>>[
              _wes2Set(0, 20, 5),
              _wes2Set(1, 0, 15),
            ]),
          ]);
      expect(shown(tester), contains('15'));
      expect(shown(tester), isNot(contains('20')));
      expect(shown(tester), isNot(contains('—')));
    });

    testWidgets('shows a dash when its sets cannot be compared',
        (WidgetTester tester) async {
      await pumpPanel(tester,
          id: _pullId,
          name: _pullName,
          setCount: 2,
          completed: <Map<String, dynamic>>[
            done(<Map<String, dynamic>>[
              _wes2Set(0, 20, 5),
              _wes2Set(1, 10, 9),
            ]),
          ]);
      expect(shown(tester), contains('—'));
      expect(shown(tester), contains('20'), reason: 'the first set is shown');
      expect(shown(tester), isNot(contains('9')));
    });
  });
}
