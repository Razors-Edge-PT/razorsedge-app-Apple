// Saved Workouts and its read-only day summary (review finding H10).
//
// The summary used to group a day's rows by name and drop their ids, and its
// Save stored the result as another workout. It now only reads. Workouts are
// edited in WES2, so the genuine edit below uses WES2's real save path.
//
// Each record is shown by itself (CR09), and bodyweight sets are compared by
// their total load (CR07).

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
import 'package:localtest222/saved_record_match.dart';
import 'package:localtest222/units/exercise_unit_registry.dart';
import 'package:localtest222/units/weight_unit.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/set_e1rm_cases.dart';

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

/// The row that the WES2 edits below change.
const Wes2ExerciseRow _editedRow = Wes2ExerciseRow(
  exerciseId: 'BBBBtwo',
  name: _name,
  circuitIndex: 1,
  orderIndex: 1,
  setCount: 1,
  source: Wes2RowSource.completedServer,
);

/// Ids, notes, order and every set in full. Lists and maps are compared by
/// their contents and types. Records would compare the lists by identity.
List<Object?> _shape(List<SummaryExercise> list) => <Object?>[
      for (final e in list)
        <String, Object?>{'id': e.id, 'note': e.note, 'sets': e.sets},
    ];

/// The summary [_rows] must give. [bWeight] is the BBBBtwo set's weight.
List<Object?> _summary([num bWeight = 60]) {
  List<Object?> sets(int row) => _rows()[row]['sets'] as List<Object?>;
  return <Object?>[
    <String, Object?>{
      'id': 'AAAAone',
      'note': 'ID AAAA',
      'sets': <Object?>[...sets(0), ...sets(3)],
    },
    <String, Object?>{
      'id': 'BBBBtwo',
      'note': 'ID BBBB',
      'sets': <Object?>[
        <String, Object?>{...sets(1).single as Map, 'weight': bWeight},
      ],
    },
    <String, Object?>{'id': null, 'note': 'older entry', 'sets': sets(2)},
  ];
}

/// Records every write made through this database, whatever code makes it.
/// Anything it doesn't support fails.
// ignore: subtype_of_sealed_class
class _LoggedDb extends Fake implements FirebaseFirestore {
  _LoggedDb(this.inner, this.writes);
  final FirebaseFirestore inner;
  final List<String> writes;

  @override
  CollectionReference<Map<String, dynamic>> collection(String path) =>
      _LoggedCollection(inner.collection(path), writes);

  @override
  Future<T> runTransaction<T>(TransactionHandler<T> handler,
      {Duration timeout = const Duration(seconds: 30),
      int maxAttempts = 5}) async {
    final result = await handler(_LoggedTransaction(writes));
    return result;
  }

  @override
  WriteBatch batch() {
    writes.add('batch');
    throw UnsupportedError('batch');
  }
}

class _LoggedTransaction extends Fake implements Transaction {
  _LoggedTransaction(this.writes);
  final List<String> writes;

  @override
  Future<DocumentSnapshot<T>> get<T extends Object?>(
          DocumentReference<T> ref) =>
      ref.get();

  @override
  Transaction set<T>(DocumentReference<T> ref, T data, [SetOptions? options]) {
    writes.add(ref.path);
    return this;
  }
}

// ignore: subtype_of_sealed_class
class _LoggedCollection extends Fake
    implements CollectionReference<Map<String, dynamic>> {
  _LoggedCollection(this.inner, this.writes);
  final CollectionReference<Map<String, dynamic>> inner;
  final List<String> writes;

  @override
  DocumentReference<Map<String, dynamic>> doc([String? path]) =>
      _LoggedDoc(inner.doc(path), writes);

  @override
  Future<DocumentReference<Map<String, dynamic>>> add(
      Map<String, dynamic> data) {
    writes.add('${inner.path}/(new)');
    return inner.add(data);
  }

  @override
  Future<QuerySnapshot<Map<String, dynamic>>> get([GetOptions? options]) =>
      inner.get(options);

  @override
  Query<Map<String, dynamic>> orderBy(Object field,
          {bool descending = false}) =>
      inner.orderBy(field, descending: descending);
}

// ignore: subtype_of_sealed_class
class _LoggedDoc extends Fake
    implements DocumentReference<Map<String, dynamic>> {
  _LoggedDoc(this.inner, this.writes);
  final DocumentReference<Map<String, dynamic>> inner;
  final List<String> writes;

  @override
  String get path => inner.path;

  @override
  CollectionReference<Map<String, dynamic>> collection(String path) =>
      _LoggedCollection(inner.collection(path), writes);

  @override
  Future<DocumentSnapshot<Map<String, dynamic>>> get([GetOptions? options]) =>
      inner.get(options);

  @override
  Stream<DocumentSnapshot<Map<String, dynamic>>> snapshots({
    bool includeMetadataChanges = false,
    ListenSource source = ListenSource.defaultSource,
  }) =>
      inner.snapshots(includeMetadataChanges: includeMetadataChanges);

  @override
  Future<void> set(Map<String, dynamic> data, [SetOptions? options]) {
    writes.add(path);
    return inner.set(data, options);
  }

  @override
  Future<void> update(Map<Object, Object?> data) {
    writes.add(path);
    return inner.update(data);
  }

  @override
  Future<void> delete() {
    writes.add(path);
    return inner.delete();
  }
}

/// Runs a transaction's writes as Firestore does. The fake's own transaction
/// ignores SetOptions, and always replaces the document. This merges only when
/// the caller asks it to.
// ignore: subtype_of_sealed_class
class _TransactionDb extends Fake implements FirebaseFirestore {
  _TransactionDb(this.inner);
  final FirebaseFirestore inner;

  @override
  CollectionReference<Map<String, dynamic>> collection(String path) =>
      inner.collection(path);

  @override
  Future<T> runTransaction<T>(TransactionHandler<T> handler,
      {Duration timeout = const Duration(seconds: 30),
      int maxAttempts = 5}) async {
    final tx = _Transaction();
    final T result = await handler(tx);
    for (final write in tx.writes) {
      await write();
    }
    return result;
  }
}

class _Transaction extends Fake implements Transaction {
  final List<Future<void> Function()> writes = <Future<void> Function()>[];

  @override
  Future<DocumentSnapshot<T>> get<T extends Object?>(
          DocumentReference<T> ref) =>
      ref.get();

  @override
  Transaction set<T>(DocumentReference<T> ref, T data, [SetOptions? options]) {
    writes.add(() => ref.set(data, options));
    return this;
  }
}

/// Every document in [col], by id.
Future<Map<String, Map<String, dynamic>>> _all(
        CollectionReference<Map<String, dynamic>> col) async =>
    <String, Map<String, dynamic>>{
      for (final d in (await col.get()).docs) d.id: d.data(),
    };

void main() {
  group('grouping', () {
    test('rows join by id only, and a row without an id stays on its own', () {
      expect(_shape(summariseExercises(_rows())), _summary());
      // The comparison itself must notice a value's type, and its place.
      expect(_shape(summariseExercises(_rows())),
          isNot(equals(_summary().reversed.toList())));
      final wrongType = _rows();
      ((wrongType[1]['sets'] as List).single as Map)['weight'] = '60';
      expect(_shape(summariseExercises(wrongType)), isNot(equals(_summary())));
    });

    test('a name used once needs no note, and the saved rows do not change', () {
      final rows = _rows().sublist(0, 1);
      final one = summariseExercises(rows);
      expect(_shape(one), <Object?>[
        <String, Object?>{
          'id': 'AAAAone', 'note': null, 'sets': _rows().first['sets'],
        },
      ]);
      one.single.sets.add(<String, dynamic>{});
      expect(rows, _rows().sublist(0, 1));
    });

    test('unusual rows are shown without an error', () {
      final list = summariseExercises(<Map<String, dynamic>>[
        <String, dynamic>{'exerciseId': 'x', 'sets': null},
        <String, dynamic>{'name': 'Row', 'circuitIndex': 2.0, 'sets': 'no'},
        <String, dynamic>{'name': 'Row', 'sets': <Object?>[null, 5]},
      ]);
      expect(_shape(list), <Object?>[
        <String, Object?>{'id': 'x', 'note': null, 'sets': <Object?>[]},
        <String, Object?>{'id': null, 'note': null, 'sets': <Object?>[]},
      ]);
      expect(list.last.circuitIndex, 2);
      expect(summariseExercises(const []), isEmpty);
    });
  });

  test('each workout is listed on its own day, with its rows as stored', () {
    ({String id, Map<String, dynamic> data}) doc(
            String id, Object? date, num weight) =>
        (
          id: id,
          data: <String, dynamic>{
            'date': date,
            'exercises': <Map<String, dynamic>>[
              <String, dynamic>{'exerciseId': 'x', 'sets': [], 'w': weight},
            ],
          },
        );
    final (:byDay, :undated) = groupSavedWorkouts([
      doc('b', Timestamp.fromDate(DateTime(2026, 11, 10, 20)), 1020),
      doc('2026-11-11', '2026-11-11', 11), // WES2: the day after
      doc('a', '2026-11-10T09:30:00.000', 1030), // an older screen
      doc('2026-11-10', '2026-11-10', 10), // WES2
      doc('2026-11-08', null, 8), // its id is its day
      doc('z', null, 0),
      doc('y', 'not a date', 1),
      doc('x', '2026-02-30', 2), // Dart would make this 2 March
      (
        id: '2026-11-09',
        data: <String, dynamic>{'date': '2026-11-09', 'exercises': 'none'},
      ),
    ]);
    List<Object?> weights(Iterable<SavedWorkout> list) => [
          for (final w in list)
            for (final e in w.exercises) e['w'],
        ];
    List<Object?> on(int day) => weights(byDay[DateTime(2026, 11, day)]!);
    expect(on(10), [10, 1030, 1020],
        reason: "never the next day, and the day's own record first");
    expect(on(11), [11]);
    expect(on(9), isEmpty);
    expect(on(8), [8]);
    expect(byDay, hasLength(4), reason: 'and nothing under today or 2 March');
    expect(undated.map((w) => w.id), ['x', 'y', 'z']);
    expect(weights(undated), [2, 1, 0]);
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
      final workouts =
          db.collection('users').doc(_uid).collection('workouts');
      await workouts.doc('2026-11-10').set(<String, dynamic>{
        'date': '2026-11-10',
        'exercises': _rows(),
      });
      final stored = await _all(workouts);

      // Everything these screens can use goes through a recording database.
      final writes = <String>[];
      final logged = _LoggedDb(db, writes);
      prefs.dispose();
      prefs = ExerciseFormulaPreferences(firestore: logged);
      ExerciseFormulaPreferences.shared = prefs;
      ExerciseUnitRegistry.shared = ExerciseUnitRegistry(firestore: logged);

      await prefs.save(_uid, 'AAAAone', E1rmFormula.brzycki);
      ExerciseUnitRegistry.shared
          .noteLocalChoice(_uid, 'BBBBtwo', ExerciseWeightUnit.lb);

      await tester.pumpWidget(MaterialApp(
        home: SavedWorkoutsScreen(firestore: logged, uid: _uid),
      ));
      await tester.pumpAndSettle();
      await tester
          .tap(find.byKey(const ValueKey<String>('saved-workout-2026-11-10')));
      await tester.pumpAndSettle();
      expect(find.byType(WorkoutSummaryScreen), findsOneWidget);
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
      const formulas = 'users/$_uid/block_planner/exercise_formulas';
      expect(writes, <String>[formulas, formulas],
          reason: 'only the two formula choices, and never a workout');
      expect(await _all(workouts), stored);
      await tester.pumpWidget(const SizedBox());

      // The recording must catch a workout write: a direct one, and one made
      // through another class.
      writes.clear();
      final own =
          logged.collection('users').doc(_uid).collection('workouts');
      await own.doc('2026-11-10').update(<String, Object?>{'x': 1});
      await own.add(<String, dynamic>{'x': 1});
      await FirestoreWes2Repository(firestore: logged).saveFieldPatch(
        uid: _uid,
        date: DateTime(2026, 11, 10),
        row: _editedRow,
        setIndex: 0,
        fieldKey: Wes2FieldKey.weight,
        value: 65.0,
      );
      expect(writes, <String>[
        'users/$_uid/workouts/2026-11-10',
        'users/$_uid/workouts/(new)',
        'users/$_uid/workouts/2026-11-10',
      ]);
    });

    for (final SetE1rmCase c in kSetE1rmCases) {
      testWidgets('${c.name}: the summary agrees with BB3',
          (WidgetTester tester) async {
        int asked = 0;
        await tester.pumpWidget(MaterialApp(
          home: WorkoutSummaryScreen(
            workoutName: 'A day',
            exercises: <Map<String, dynamic>>[
              <String, dynamic>{
                'exerciseId': c.ordinary ? kCaseBenchId : kCasePullId,
                'name': c.ordinary ? kCaseBenchName : kCasePullName,
                'sets': <Map<String, dynamic>>[c.set],
              },
            ],
            uid: _uid,
            bodyweight: () async {
              asked++;
              return c.bodyweightKg;
            },
          ),
        ));
        await tester.pumpAndSettle();
        expect(asked, c.ordinary ? 0 : 1);
        final String weight =
            formatWeightKg((c.set['weight'] as num).toDouble(),
                ExerciseWeightUnit.kg);
        expect(find.text('$weight × 1 @ RIR 0'),
            c.e1rmKg == null ? findsNothing : findsOneWidget);
        expect(find.text('Best set: — (bodyweight not known)'),
            c.e1rmKg == null ? findsOneWidget : findsNothing);

        await tester
            .tap(find.text(c.ordinary ? kCaseBenchName : kCasePullName));
        await tester.pumpAndSettle();
        expect(find.text(weight), findsOneWidget, reason: 'as it was saved');
        expect(
            find.text(c.e1rmKg == null
                ? '—'
                : formatWeightKg(c.e1rmKg!, ExerciseWeightUnit.kg,
                    withSuffix: false)),
            findsOneWidget);
      });
    }

    testWidgets('the best bodyweight set is the heaviest in total, and nothing '
        'unlifted counts', (WidgetTester tester) async {
      Future<void> show(Future<double?> Function() bodyweight) async {
        await tester.pumpWidget(MaterialApp(
          home: WorkoutSummaryScreen(
            key: UniqueKey(),
            workoutName: 'A day',
            exercises: const <Map<String, dynamic>>[
              <String, dynamic>{
                'exerciseId': kCasePullId,
                'name': kCasePullName,
                'sets': <Map<String, dynamic>>[
                  <String, dynamic>{'weight': 95, 'reps': 1, 'rir': 0},
                  <String, dynamic>{
                    'setIndex': 1, 'weight': 20, 'reps': 1, 'rir': 0,
                  },
                  <String, dynamic>{'setIndex': 2, 'reps': 30, 'rir': 0},
                  <String, dynamic>{
                    'setIndex': 3, 'weight': 50, 'reps': 0, 'rir': 0,
                  },
                ],
              },
            ],
            uid: _uid,
            bodyweight: bodyweight,
          ),
        ));
        await tester.pumpAndSettle();
      }

      await show(() async => 80);
      expect(find.text('20 kg × 1 @ RIR 0'), findsOneWidget);
      // Without a bodyweight, only the old total can be compared.
      await show(() async => null);
      expect(find.text('95 kg × 1 @ RIR 0'), findsOneWidget);
      await show(() async => throw StateError('offline'));
      expect(find.text('95 kg × 1 @ RIR 0'), findsOneWidget);
      expect(tester.takeException(), isNull);
    });

    // CR09, with the same kinds of record as the server's inventory.
    testWidgets('every record can be opened by itself, and no copy looks like '
        'extra training', (WidgetTester tester) async {
      tester.view.physicalSize = const Size(900, 3000);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
      final workouts =
          db.collection('users').doc(_uid).collection('workouts');
      Map<String, dynamic> record(Object? date, String? id, String name,
              List<(num, int)> sets) =>
          <String, dynamic>{
            if (date != null) 'date': date,
            'exercises': <Map<String, dynamic>>[
              <String, dynamic>{
                if (id != null) 'exerciseId': id,
                'name': name,
                'sets': <Map<String, dynamic>>[
                  for (final (int i, (num, int) s) in sets.indexed)
                    <String, dynamic>{
                      'setIndex': i, 'weight': s.$1, 'reps': s.$2, 'rir': 0,
                    },
                ],
              },
            ],
          };
      const String iso = '2026-11-10T00:00:00.000';
      final Map<String, Map<String, dynamic>> records =
          <String, Map<String, dynamic>>{
        '2026-11-10': record('2026-11-10', 'B', 'Bench', [(150, 3)]),
        '2026-11-11': record('2026-11-11', 'S', 'Squat', [(180, 5)]),
        'exact1': record(iso, 'B', 'Bench', [(150, 3)]),
        'named1': record(iso, null, 'Bench', [(150, 3)]),
        'near01': record(iso, 'B', 'Bench', [(150, 3), (52.5, 10)]),
        'next01': record(iso, null, 'Squat', [(180, 5)]),
        'other1': record(iso, 'R', 'Row', [(70, 9)]),
        'bad001': record('not a date', 'D', 'Dips', [(33, 7)]),
        'none01': record(null, 'C', 'Curl', [(22, 11)]),
      };
      for (final MapEntry<String, Map<String, dynamic>> r in records.entries) {
        await workouts.doc(r.key).set(r.value);
      }
      final stored = await _all(workouts);
      await tester.pumpWidget(
          MaterialApp(home: SavedWorkoutsScreen(firestore: db, uid: _uid)));
      await tester.pumpAndSettle();

      const Map<String, RecordMatch?> expected = <String, RecordMatch?>{
        '2026-11-10': null,
        '2026-11-11': null,
        'exact1': RecordMatch.exact,
        'named1': RecordMatch.ambiguous,
        'near01': RecordMatch.similar,
        'next01': RecordMatch.wrongDay,
        'other1': RecordMatch.unique,
      };
      const String unknown = 'The date of this record could not be read.';
      expect(find.text('Unknown date'), findsOneWidget);
      expect(find.byType(Card), findsNWidgets(3),
          reason: 'two days and the unknown ones, and none under today');

      for (final String id in records.keys) {
        final Finder tile = find.byKey(ValueKey<String>('saved-workout-$id'));
        expect(tile, findsOneWidget, reason: id);
        final String? note = expected.containsKey(id)
            ? savedWorkoutNote(expected[id])
            : unknown;
        if (note != null) {
          expect(find.descendant(of: tile, matching: find.text(note)),
              findsOneWidget,
              reason: id);
        }

        await tester.tap(tile);
        await tester.pumpAndSettle();
        final WorkoutSummaryScreen summary = tester
            .widget<WorkoutSummaryScreen>(find.byType(WorkoutSummaryScreen));
        expect(summary.exercises, records[id]!['exercises'],
            reason: '$id, with nothing added from another record');
        expect(summary.note, note);
        if (note != null) expect(find.text(note), findsOneWidget);
        expect(find.byType(Card), findsOneWidget);
        await tester.tap(find.byType(BackButton));
        await tester.pumpAndSettle();
      }
      expect(await _all(workouts), stored);
      for (final RecordMatch match in RecordMatch.values) {
        expect(savedWorkoutNote(match)!.toLowerCase(),
            isNot(anyOf(contains('delete'), contains('duplicate'))));
      }
    });

    // CR09.a: the list passes a record's sets through as they are stored. A
    // set an older screen saved as {actualWeight, actualReps} is shown,
    // chosen and estimated as it was lifted, through a read-only accessor.
    testWidgets('a set saved under the older names is shown and estimated as '
        'lifted, and nothing is written', (WidgetTester tester) async {
      tester.view.physicalSize = const Size(900, 3000);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
      final workouts =
          db.collection('users').doc(_uid).collection('workouts');
      final Map<String, dynamic> saved = <String, dynamic>{
        'date': '2026-11-12',
        'exercises': <Map<String, dynamic>>[
          <String, dynamic>{
            'exerciseId': 'B', 'name': 'Bench',
            'sets': <Map<String, dynamic>>[
              <String, dynamic>{'weight': 150, 'reps': 3, 'rir': 0},
              <String, dynamic>{'actualWeight': 52.5, 'actualReps': 10},
            ],
          },
          <String, dynamic>{
            'exerciseId': 'C', 'name': 'Curl',
            'sets': <Map<String, dynamic>>[
              <String, dynamic>{'actualWeight': 40, 'actualReps': 8, 'actualRir': 2},
            ],
          },
        ],
      };
      await workouts.doc('2026-11-12').set(saved);
      final stored = await _all(workouts);
      final writes = <String>[];
      final logged = _LoggedDb(db, writes);
      prefs.dispose();
      prefs = ExerciseFormulaPreferences(firestore: logged);
      ExerciseFormulaPreferences.shared = prefs;
      ExerciseUnitRegistry.shared = ExerciseUnitRegistry(firestore: logged);

      // The E1RM a canonical set of the same load gets: the twin.
      Future<String> twinE1rm(Map<String, dynamic> set, String id, String name) async {
        await tester.pumpWidget(const SizedBox());
        await tester.pumpWidget(MaterialApp(
          home: WorkoutSummaryScreen(
            workoutName: 'Twin',
            exercises: <Map<String, dynamic>>[
              <String, dynamic>{'exerciseId': id, 'name': name, 'sets': <Map<String, dynamic>>[set]},
            ],
            uid: _uid,
            bodyweight: () async => null,
          ),
        ));
        await tester.pumpAndSettle();
        await tester.tap(find.text(name));
        await tester.pumpAndSettle();
        // The expanded table: its header, then weight, reps, RIR and E1RM.
        final List<String?> texts =
            tester.widgetList<Text>(find.byType(Text)).map((t) => t.data).toList();
        return texts[texts.indexOf('E1RM') + 4]!;
      }
      final String benchTwin = await twinE1rm(
          <String, dynamic>{'weight': 52.5, 'reps': 10}, 'B', 'Bench');
      final String curlTwin = await twinE1rm(
          <String, dynamic>{'weight': 40, 'reps': 8, 'rir': 2}, 'C', 'Curl');
      expect(benchTwin, isNot('—'));

      await tester.pumpWidget(MaterialApp(
        home: SavedWorkoutsScreen(firestore: logged, uid: _uid),
      ));
      await tester.pumpAndSettle();
      await tester
          .tap(find.byKey(const ValueKey<String>('saved-workout-2026-11-12')));
      await tester.pumpAndSettle();
      final String kg150 = formatWeightKg(150, ExerciseWeightUnit.kg);
      final String kg52 = formatWeightKg(52.5, ExerciseWeightUnit.kg);
      final String kg40 = formatWeightKg(40, ExerciseWeightUnit.kg);
      expect(find.text('$kg150 × 3 @ RIR 0'), findsOneWidget,
          reason: 'the heavier canonical set is still the best');
      expect(find.text('$kg40 × 8 @ RIR 2'), findsOneWidget,
          reason: 'an older set alone is the best set, with its own RIR');
      await tester.tap(find.text('Bench'));
      await tester.tap(find.text('Curl'));
      await tester.pumpAndSettle();
      expect(find.text(kg52), findsOneWidget, reason: '52.5, not 0');
      expect(find.text('10'), findsOneWidget, reason: '10 reps, not 0');
      expect(find.text('0 kg'), findsNothing);
      expect(find.text('2.0'), findsOneWidget, reason: 'an explicit RIR is kept');
      expect(find.text('0.0'), findsNWidgets(2),
          reason: 'an explicit 0, and a missing RIR shown as today');
      expect(find.text(benchTwin), findsOneWidget,
          reason: 'estimated exactly like the same set saved canonically');
      expect(find.text(curlTwin), findsOneWidget);

      final WorkoutSummaryScreen summary = tester
          .widget<WorkoutSummaryScreen>(find.byType(WorkoutSummaryScreen));
      expect(summary.exercises, saved['exercises'],
          reason: 'the sets are passed and kept exactly as stored');
      expect(writes, isEmpty, reason: 'nothing is ever written');
      expect(await _all(workouts), stored);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets("a bodyweight set uses its own day's weigh-in, when known",
        (WidgetTester tester) async {
      final user = db.collection('users').doc(_uid);
      for (final (String day, num kg) in const <(String, num)>[
        ('2026-11-08', 80),
        ('2026-11-12', 99), // too late to use
      ]) {
        await user.collection('weights').add(<String, dynamic>{
          'weight': kg,
          'unit': 'kg',
          'timestamp': Timestamp.fromDate(DateTime.parse('${day}T07:00:00')),
        });
      }
      for (final String day in const <String>['2026-11-01', '2026-11-10']) {
        await user.collection('workouts').doc(day).set(<String, dynamic>{
          'date': day,
          'exercises': <Map<String, dynamic>>[
            <String, dynamic>{
              'exerciseId': kCasePullId,
              'name': kCasePullName,
              'sets': <Map<String, dynamic>>[
                <String, dynamic>{
                  'setIndex': 0, 'weight': 20, 'reps': 1, 'rir': 0,
                },
              ],
            },
          ],
        });
      }
      await tester.pumpWidget(
          MaterialApp(home: SavedWorkoutsScreen(firestore: db, uid: _uid)));
      await tester.pumpAndSettle();
      for (final (String day, String e1rm) in const <(String, String)>[
        ('2026-11-10', '100'),
        ('2026-11-01', '—'), // before the first weigh-in
      ]) {
        await tester
            .tap(find.byKey(ValueKey<String>('saved-workout-$day')));
        await tester.pumpAndSettle();
        await tester.tap(find.text(kCasePullName));
        await tester.pumpAndSettle();
        expect(find.text(e1rm), findsOneWidget, reason: day);
        await tester.tap(find.byType(BackButton));
        await tester.pumpAndSettle();
      }
    });

    test('the summary has no database access at all', () {
      final src = File('lib/WorkoutSummaryScreen.dart').readAsStringSync();
      // Not '.update(', which is also how a Dart Map is changed. The test
      // above checks the writes themselves.
      for (final word in <String>['cloud_firestore', 'firebase_auth', '.set(',
          '.delete(', 'FirebaseFirestore', 'runTransaction', 'WriteBatch',
          'DocumentReference', 'CollectionReference']) {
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
      'sentinel': <String, dynamic>{
        'list': <Object?>[1, 'two', null],
        'at': Timestamp(1000, 5),
      },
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
    final expected = await _all(workouts);
    final edited = expected['2026-11-10']!;

    // WES2 changes the weight, keeps its set count, and stamps the document.
    // Nothing else may change: no other field, row, set or document.
    Future<void> expectOnlyThatEdit() async {
      final now = await _all(workouts);
      expect(now['2026-11-10']!.remove('lastEditedAt'), isA<Timestamp>());
      expect(now, <String, Object?>{
        ...expected,
        '2026-11-10': <String, Object?>{
          ...edited,
          'exercises': <Object?>[
            for (final (int i, Map<String, dynamic> row) in _rows().indexed)
              if (i == 1)
                <String, Object?>{
                  ...row,
                  'setCount': 1,
                  'sets': <Object?>[
                    <String, Object?>{
                      ...(row['sets'] as List).single as Map,
                      'weight': 65.0,
                    },
                  ],
                }
              else
                row,
          ],
        },
      });
    }

    await FirestoreWes2Repository(firestore: _TransactionDb(db)).saveFieldPatch(
      uid: _uid,
      date: DateTime(2026, 11, 10),
      row: _editedRow,
      setIndex: 0,
      fieldKey: Wes2FieldKey.weight,
      value: 65.0,
    );
    await expectOnlyThatEdit();
    final saved = (await workouts.doc('2026-11-10').get()).data()!;

    // The same write without merge replaces the document. The database above
    // must not hide that, and the check must fail.
    final Map<String, dynamic> patch = <String, dynamic>{
      for (final key in const <String>[
        'userId', 'date', 'lastEditedAt', 'exercises', 'wesPlannedExercises',
      ])
        key: saved[key],
    };
    Future<void> write([SetOptions? options]) =>
        _TransactionDb(db).runTransaction((tx) async {
          tx.set(workouts.doc('2026-11-10'), patch, options);
        });
    await write(SetOptions(merge: true));
    await expectOnlyThatEdit();
    await write();
    expect((await workouts.doc('2026-11-10').get()).data(),
        isNot(contains('sentinel')));
    await expectLater(expectOnlyThatEdit(), throwsA(isA<TestFailure>()));

    // Loaded again, no set has moved to another exercise.
    final reloaded = groupSavedWorkouts([(id: '2026-11-10', data: saved)]);
    expect(
        _shape(summariseExercises(
            reloaded.byDay[DateTime(2026, 11, 10)]!.single.exercises)),
        _summary(65.0));
  });
}
