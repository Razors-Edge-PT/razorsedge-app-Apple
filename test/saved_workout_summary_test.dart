// Saved Workouts and its read-only day summary (review finding H10).
//
// The summary used to group a day's rows by name and drop their ids, and its
// Save stored the result as another workout. It now only reads. Workouts are
// edited in WES2, so the genuine edit below uses WES2's real save path.

import 'dart:convert';
import 'dart:io';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:fake_cloud_firestore/fake_cloud_firestore.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/SavedWorkoutsScreen.dart';
import 'package:localtest222/WES2_models.dart';
import 'package:localtest222/WES2_repository.dart';
import 'package:localtest222/WorkoutSummaryScreen.dart';
import 'package:localtest222/e1rm.dart';
import 'package:localtest222/exercise_formula_preferences.dart';
import 'package:localtest222/units/exercise_unit_registry.dart';
import 'package:localtest222/units/weight_unit.dart';
import 'package:shared_preferences/shared_preferences.dart';

const String _uid = 'athlete';
const String _name = 'Bench Press';

/// Two different exercises called "Bench Press", one of them logged twice (once
/// with its id in other letter case), and a row from before ids existed.
List<Map<String, dynamic>> _rows() => <Map<String, dynamic>>[
      <String, dynamic>{
        'exerciseId': 'AAAAone',
        'name': _name,
        'type': 'Barbell',
        'circuitIndex': 0,
        'exerciseExecutionNote': 'keep me',
        'sets': <Map<String, dynamic>>[
          <String, dynamic>{
            'setIndex': 0, 'setId': 's-a0', 'weight': 100, 'reps': 12,
            'rir': 2, 'velocity': 0.4, 'custom': <String, dynamic>{'x': 1},
          },
        ],
      },
      <String, dynamic>{
        'exerciseId': 'BBBBtwo',
        'name': _name,
        'circuitIndex': 1,
        'sets': <Map<String, dynamic>>[
          <String, dynamic>{
            'setIndex': 0, 'setId': 's-b0', 'weight': 60, 'reps': 12, 'rir': 2,
          },
        ],
      },
      <String, dynamic>{
        'name': _name,
        'sets': <Map<String, dynamic>>[
          <String, dynamic>{'weight': 40, 'reps': 12, 'rir': 2},
        ],
      },
      <String, dynamic>{
        'id': 'aaaaONE',
        'name': 'Bench (old name)',
        'sets': <Map<String, dynamic>>[
          <String, dynamic>{'weight': 90, 'reps': 5, 'rir': 1},
        ],
      },
    ];

List<(String?, String?, List<Object?>)> _shape(List<SummaryExercise> list) => [
      for (final e in list)
        (e.id, e.note, [for (final s in e.sets) s['weight']]),
    ];

void main() {
  group('grouping', () {
    test('rows join by id only, and a row without an id stays on its own', () {
      expect(_shape(summariseExercises(_rows())), [
        ('AAAAone', 'ID AAAA', [100, 90]),
        ('BBBBtwo', 'ID BBBB', [60]),
        (null, 'older entry', [40]),
      ]);
    });

    test('a name used once needs no note, and the saved rows do not change', () {
      final rows = _rows().sublist(0, 1);
      final before = jsonEncode(rows);
      final one = summariseExercises(rows);
      expect(_shape(one), [('AAAAone', null, [100])]);
      one.single.sets.add(<String, dynamic>{});
      expect(jsonEncode(rows), before);
    });

    test('unusual rows are shown without an error', () {
      final list = summariseExercises(<Map<String, dynamic>>[
        <String, dynamic>{'exerciseId': 'x', 'sets': null},
        <String, dynamic>{'name': 'Row', 'circuitIndex': 2.0, 'sets': 'no'},
        <String, dynamic>{'name': 'Row', 'sets': <Object?>[null, 5]},
      ]);
      expect(_shape(list), [('x', null, []), (null, null, [])]);
      expect(list.last.circuitIndex, 2);
      expect(summariseExercises(const []), isEmpty);
    });
  });

  test('each workout is listed on its own day, with its rows as stored', () {
    Map<String, dynamic> doc(Object? date, num weight) => <String, dynamic>{
          'date': date,
          'exercises': <Map<String, dynamic>>[
            <String, dynamic>{'exerciseId': 'x', 'sets': [], 'w': weight},
          ],
        };
    final grouped = groupSavedWorkouts(<Map<String, dynamic>>[
      doc('2026-11-11', 11), // WES2: the day after
      doc('2026-11-10', 10), // WES2
      doc('2026-11-10T09:30:00.000', 1030), // an older screen
      doc(Timestamp.fromDate(DateTime(2026, 11, 10, 20)), 1020),
      doc(null, 0),
      <String, dynamic>{'date': '2026-11-09', 'exercises': 'none'},
    ]);
    List<Object?> on(int day) => [
          for (final w in grouped[DateTime(2026, 11, day)]!)
            for (final e in w.exercises) e['w'],
        ];
    expect(on(10), [10, 1030, 1020], reason: 'never the next day');
    expect(on(11), [11]);
    expect(on(9), isEmpty);
    expect(grouped, hasLength(3));
  });

  group('on screen', () {
    late FakeFirebaseFirestore db;
    late ExerciseFormulaPreferences prefs;

    setUp(() {
      SharedPreferences.setMockInitialValues(<String, Object>{});
      db = FakeFirebaseFirestore();
      prefs = ExerciseFormulaPreferences(firestore: db);
      ExerciseFormulaPreferences.shared = prefs;
      ExerciseUnitRegistry.shared = ExerciseUnitRegistry(firestore: db);
    });

    tearDown(() {
      ExerciseFormulaPreferences.shared = ExerciseFormulaPreferences();
      prefs.dispose();
      ExerciseUnitRegistry.shared = ExerciseUnitRegistry();
    });

    testWidgets('each exercise uses its own formula and unit, and nothing is '
        'written', (WidgetTester tester) async {
      tester.view.physicalSize = const Size(900, 3000);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
      final day = db.collection('users').doc(_uid).collection('workouts')
          .doc('2026-11-10');
      await day.set(<String, dynamic>{
        'date': '2026-11-10',
        'exercises': _rows(),
      });
      final stored = jsonEncode((await day.get()).data());

      await prefs.save(_uid, 'AAAAone', E1rmFormula.brzycki);
      ExerciseUnitRegistry.shared
          .noteLocalChoice(_uid, 'BBBBtwo', ExerciseWeightUnit.lb);

      await tester.pumpWidget(MaterialApp(
        home: WorkoutSummaryScreen(
          workoutName: 'Tue 10 Nov 2026',
          exercises: _rows(),
          uid: _uid,
        ),
      ));
      await tester.pumpAndSettle();
      for (final label in <String>['ID AAAA', 'ID BBBB', 'older entry']) {
        await tester.tap(find.text('$_name ($label)'));
        await tester.pumpAndSettle();
      }

      String e1rm(E1rmFormula f, double w, ExerciseWeightUnit unit) =>
          formatWeightKg(f.estimate(w, 12, 2)!, unit, withSuffix: false);
      expect(find.text(e1rm(E1rmFormula.brzycki, 100, ExerciseWeightUnit.kg)),
          findsOneWidget);
      expect(find.text(e1rm(E1rmFormula.goodlift, 60, ExerciseWeightUnit.lb)),
          findsOneWidget);
      expect(find.text(e1rm(E1rmFormula.goodlift, 40, ExerciseWeightUnit.kg)),
          findsOneWidget, reason: 'it could be either, so the official formula');
      expect(find.text('90 kg'), findsOneWidget, reason: 'with its own id');

      // Nothing on this screen can edit or save.
      expect(find.byIcon(Icons.edit), findsNothing);
      expect(find.byIcon(Icons.save), findsNothing);
      expect(find.byType(FloatingActionButton), findsNothing);

      // Choosing a formula elsewhere updates the numbers, and never a workout.
      await prefs.save(_uid, 'AAAAone', E1rmFormula.epley);
      await tester.pumpAndSettle();
      expect(find.text(e1rm(E1rmFormula.epley, 100, ExerciseWeightUnit.kg)),
          findsOneWidget);
      expect(jsonEncode((await day.get()).data()), stored);
      expect((await day.parent.get()).docs, hasLength(1));
      await tester.pumpWidget(const SizedBox());
    });

    test('the summary has no database access at all', () {
      final src = File('lib/WorkoutSummaryScreen.dart').readAsStringSync();
      for (final word in <String>['cloud_firestore', 'firebase_auth', '.set(',
          '.update(', '.delete(', 'FirebaseFirestore']) {
        expect(src, isNot(contains(word)), reason: word);
      }
    });
  });

  test('a real edit in WES2 changes one value and nothing else', () async {
    final db = FakeFirebaseFirestore();
    final workouts = db.collection('users').doc(_uid).collection('workouts');
    await workouts.doc('2026-11-10').set(<String, dynamic>{
      'date': '2026-11-10',
      'userId': _uid,
      'workoutFeeling': 'good',
      'exercises': _rows(),
      'wesPlannedExercises': <Object?>[],
    });
    // An older workout on the same day, and one on the next day.
    await workouts.doc('legacyAutoId').set(<String, dynamic>{
      'date': '2026-11-10T09:30:00.000',
      'exercises': _rows(),
    });
    await workouts.doc('2026-11-11').set(<String, dynamic>{
      'date': '2026-11-11',
      'exercises': _rows(),
    });
    Future<String> raw(String id) async =>
        jsonEncode((await workouts.doc(id).get()).data());
    final legacy = await raw('legacyAutoId');
    final nextDay = await raw('2026-11-11');

    await FirestoreWes2Repository(firestore: db).saveFieldPatch(
      uid: _uid,
      date: DateTime(2026, 11, 10),
      row: const Wes2ExerciseRow(
        exerciseId: 'BBBBtwo',
        name: _name,
        circuitIndex: 1,
        orderIndex: 1,
        setCount: 1,
        source: Wes2RowSource.completedServer,
      ),
      setIndex: 0,
      fieldKey: Wes2FieldKey.weight,
      value: 65.0,
    );

    final saved = (await workouts.doc('2026-11-10').get()).data()!;
    final expected = _rows();
    ((expected[1]['sets'] as List).single as Map)['weight'] = 65.0;
    expect(jsonEncode(saved['exercises']), jsonEncode(expected));
    expect(saved['workoutFeeling'], 'good');
    expect(await raw('legacyAutoId'), legacy);
    expect(await raw('2026-11-11'), nextDay);
    expect((await workouts.get()).docs, hasLength(3), reason: 'no new workout');

    // Loaded again, no set has moved to another exercise.
    final reloaded = groupSavedWorkouts(<Map<String, dynamic>>[saved]);
    expect(
        _shape(summariseExercises(
            reloaded[DateTime(2026, 11, 10)]!.single.exercises)),
        [
          ('AAAAone', 'ID AAAA', [100, 90]),
          ('BBBBtwo', 'ID BBBB', [65]),
          (null, 'older entry', [40]),
        ]);
  });
}
