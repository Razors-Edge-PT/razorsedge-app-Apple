// Top Sets over a whole history (review findings N02, N03, N04 and T04), on
// the real screen.
//
//  * An E1RM ranking is called partial until every workout, and every weigh-in
//    it needs, has loaded. Retry continues where loading stopped.
//  * Each bodyweight set uses the bodyweight recorded on or before its own day,
//    however long ago that was.
//  * Top Sets and Analytics agree about which rows belong to an exercise.

import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:fake_cloud_firestore/fake_cloud_firestore.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:intl/intl.dart';
import 'package:localtest222/analytics_history_loader.dart';
import 'package:localtest222/bodyweight_load.dart';
import 'package:localtest222/e1rm.dart';
import 'package:localtest222/exercise_catalog.dart';
import 'package:localtest222/exercise_details_screen.dart';
import 'package:localtest222/exercise_formula_preferences.dart';
import 'package:localtest222/periodization_model_utils.dart';
import 'package:localtest222/top_sets_bodyweight_metrics.dart';
import 'package:localtest222/top_sets_screen.dart';
import 'package:localtest222/top_sets_weigh_ins.dart';
import 'package:localtest222/units/weight_unit.dart';
import 'package:localtest222/workout_model.dart';
import 'package:shared_preferences/shared_preferences.dart';

const String _bench = 'benchId';
const String _benchName = 'Bench Test';
const String _chin = 'XM9026peNIu0R8qh7UqY';
const String _chinName = 'Chin-Up';

/// Runs before each read of `users/{uid}/{name}`. It can wait, or throw to
/// fail the read. Also counts the reads and the documents they return.
class _Reads {
  Future<void> Function(String path, int nth)? before;
  final Map<String, int> calls = <String, int>{};
  final Map<String, int> documents = <String, int>{};
}

// ignore: subtype_of_sealed_class
class _HookedDb extends Fake implements FirebaseFirestore {
  _HookedDb(this.inner, this.reads);
  final FirebaseFirestore inner;
  final _Reads reads;

  @override
  CollectionReference<Map<String, dynamic>> collection(String path) =>
      _HookedQuery(inner.collection(path), reads, path);
}

// ignore: subtype_of_sealed_class
class _HookedDoc extends Fake implements DocumentReference<Map<String, dynamic>> {
  _HookedDoc(this.inner, this.reads);
  final DocumentReference<Map<String, dynamic>> inner;
  final _Reads reads;

  @override
  CollectionReference<Map<String, dynamic>> collection(String path) =>
      _HookedQuery(inner.collection(path), reads, '${inner.id}/$path');
}

// ignore: subtype_of_sealed_class
class _HookedQuery extends Fake
    implements CollectionReference<Map<String, dynamic>> {
  _HookedQuery(this.inner, this.reads, this.name);
  final Query<Map<String, dynamic>> inner;
  final _Reads reads;
  final String name;

  Query<Map<String, dynamic>> _next(Query<Map<String, dynamic>> q) =>
      _HookedQuery(q, reads, name);

  @override
  DocumentReference<Map<String, dynamic>> doc([String? path]) => _HookedDoc(
      (inner as CollectionReference<Map<String, dynamic>>).doc(path), reads);

  @override
  Query<Map<String, dynamic>> orderBy(Object field, {bool descending = false}) =>
      _next(inner.orderBy(field, descending: descending));

  @override
  Query<Map<String, dynamic>> limit(int limit) => _next(inner.limit(limit));

  @override
  Query<Map<String, dynamic>> startAfterDocument(
          DocumentSnapshot<Object?> documentSnapshot) =>
      _next(inner.startAfterDocument(documentSnapshot));

  @override
  Future<QuerySnapshot<Map<String, dynamic>>> get([GetOptions? options]) async {
    final int nth = reads.calls.update(name, (n) => n + 1, ifAbsent: () => 1);
    await reads.before?.call(name, nth);
    final snap = await inner.get();
    reads.documents
        .update(name, (n) => n + snap.size, ifAbsent: () => snap.size);
    return snap;
  }
}

Map<String, dynamic> _row(String? id, String name, num weight, int reps,
        {Map<String, dynamic> extra = const <String, dynamic>{}}) =>
    <String, dynamic>{
      if (id != null) 'exerciseId': id,
      'name': name,
      'sets': <Map<String, dynamic>>[
        <String, dynamic>{'weight': weight, 'reps': reps, 'rir': 0, ...extra},
      ],
    };

Finder _rich(String text) => find.textContaining(text, findRichText: true);

void main() {
  late FakeFirebaseFirestore inner;
  late _Reads reads;
  late ExerciseFormulaPreferences prefs;

  setUp(() {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    inner = FakeFirebaseFirestore();
    reads = _Reads();
    prefs = ExerciseFormulaPreferences(firestore: inner);
    ExerciseFormulaPreferences.shared = prefs;
  });

  tearDown(() {
    PeriodizationModelUtils.clearHistorySnapshot();
    ExerciseFormulaPreferences.shared = ExerciseFormulaPreferences();
    prefs.dispose();
  });

  String key(DateTime d) => DateFormat('yyyy-MM-dd').format(d);
  final DateTime newest = DateTime(2026, 6, 30);
  DateTime daysBefore(int n) =>
      DateTime(newest.year, newest.month, newest.day - n);

  Future<void> log(String uid, DateTime day, List<Map<String, dynamic>> rows) =>
      inner.collection('users').doc(uid).collection('workouts').doc(key(day))
          .set(<String, dynamic>{'date': key(day), 'exercises': rows});

  Future<void> weigh(String uid, DateTime at, num kg,
          {String? tod, String unit = 'kg'}) =>
      inner.collection('users').doc(uid).collection('weights').add(
          <String, dynamic>{
            'weight': kg,
            'unit': unit,
            'timestamp': Timestamp.fromDate(at),
            if (tod != null) 'tod': tod,
          });

  /// [count] workouts, newest first, with a light bench in each.
  Future<void> fill(String uid, int count, {num weight = 60}) async {
    for (int i = 0; i < count; i++) {
      await log(uid, daysBefore(i), [_row(_bench, _benchName, weight, 5)]);
    }
  }

  Widget screen({
    String uid = 'a',
    String? id = _bench,
    String name = _benchName,
    Future<List<CatalogExercise>> Function(String uid)? catalogue,
  }) =>
      MaterialApp(
        home: TopSetsScreen(
          firestore: _HookedDb(inner, reads),
          athleteUid: uid,
          exerciseId: id,
          exerciseName: name,
          recentWorkouts: const <Workout>[],
          catalogLoaderForUid:
              catalogue ?? (_) async => const <CatalogExercise>[],
        ),
      );

  Future<void> show(WidgetTester tester, Widget widget) async {
    tester.view.physicalSize = const Size(900, 20000);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(widget);
    await tester.pumpAndSettle();
  }

  Future<void> sortBy(WidgetTester tester, String label) async {
    await tester.tap(find.text('Sort'));
    await tester.pump(const Duration(seconds: 1));
    await tester.tap(find.text(label));
    await tester.pump(const Duration(seconds: 1));
  }

  Finder tile(DateTime day) =>
      find.byKey(ValueKey<String>('top-set-workout-${key(day)}'));

  // ── N02: partial rankings ────────────────────────────────────────────────

  group('a partial ranking', () {
    testWidgets('says so when the page with the winner fails, and Retry '
        'finishes it without duplicates', (WidgetTester tester) async {
      await fill('a', 120);
      final DateTime winner = daysBefore(70); // on the second page
      await log('a', winner, [_row(_bench, _benchName, 200, 3)]);
      bool broken = true;
      reads.before = (path, nth) async {
        if (path == 'a/workouts' && nth > 1 && broken) throw Exception('offline');
      };
      await show(tester, screen());
      expect(find.textContaining('Partial'), findsNothing,
          reason: 'sorted by date, so it ranks nothing');

      await sortBy(tester, 'Sort by Top E1RM');
      await tester.pumpAndSettle();
      expect(find.text('Partial ranking: some workouts could not be loaded.'),
          findsOneWidget);
      expect(_rich('200 kg x 3'), findsNothing);

      // It still fails. The warning must stay.
      await tester.tap(find.text('Retry'));
      await tester.pumpAndSettle();
      expect(find.textContaining('Partial ranking'), findsOneWidget);

      broken = false;
      await tester.tap(find.text('Retry'));
      await tester.pumpAndSettle();
      expect(find.textContaining('Partial'), findsNothing);
      expect(find.text('Retry'), findsNothing);
      expect(find.text('Load more'), findsNothing);
      expect(tester.getTopLeft(tile(winner)).dy,
          lessThan(tester.getTopLeft(tile(newest)).dy));
      expect(find.byType(TopSetWorkoutTile), findsNWidgets(120));
      expect(reads.documents['a/workouts'], 120, reason: 'each was read once');
    });

    testWidgets('keeps its label until the last page has loaded',
        (WidgetTester tester) async {
      await fill('a', 120);
      final gates = <int, Completer<void>>{
        2: Completer<void>(),
        3: Completer<void>(),
      };
      reads.before = (path, nth) async {
        if (path == 'a/workouts') await gates[nth]?.future;
      };
      await show(tester, screen());
      await sortBy(tester, 'Sort by Top E1RM');
      const label = 'Partial ranking: still loading older workouts…';
      expect(find.text(label), findsOneWidget);
      gates[2]!.complete();
      await tester.pump(const Duration(seconds: 1));
      expect(reads.calls['a/workouts'], 3);
      expect(find.text(label), findsOneWidget, reason: 'one page is still left');
      gates[3]!.complete();
      await tester.pumpAndSettle();
      expect(find.textContaining('Partial'), findsNothing);
    });

    testWidgets('changing the sort stops it, and changing back continues',
        (WidgetTester tester) async {
      await fill('a', 170);
      final gate = Completer<void>();
      reads.before = (path, nth) async {
        if (path == 'a/workouts' && nth == 2) await gate.future;
      };
      await show(tester, screen());
      await sortBy(tester, 'Sort by Top E1RM');
      await sortBy(tester, 'Sort by Date');
      gate.complete();
      await tester.pumpAndSettle();
      expect(reads.calls['a/workouts'], 2, reason: 'it stopped');
      expect(find.textContaining('Partial'), findsNothing);

      await sortBy(tester, 'Sort by Top E1RM');
      await tester.pumpAndSettle();
      expect(reads.documents['a/workouts'], 170);
      expect(find.textContaining('Partial'), findsNothing);
    });

    testWidgets('after a failure, "Load more" also loads the rest',
        (WidgetTester tester) async {
      await fill('a', 170);
      reads.before = (path, nth) async {
        if (path == 'a/workouts' && nth == 2) throw Exception('offline');
      };
      await show(tester, screen());
      await sortBy(tester, 'Sort by Top E1RM');
      await tester.pumpAndSettle();
      expect(find.textContaining('Partial ranking'), findsOneWidget);
      await tester.tap(find.text('Load more'));
      await tester.pumpAndSettle();
      expect(reads.documents['a/workouts'], 170);
      expect(find.textContaining('Partial'), findsNothing);
    });

    testWidgets('a failed first page is never shown as no workouts',
        (WidgetTester tester) async {
      await fill('a', 3);
      reads.before = (path, nth) async {
        if (nth == 1) throw Exception('offline');
      };
      await show(tester, screen());
      expect(find.text('some workouts could not be loaded.'), findsOneWidget);
      expect(find.text('No previous workouts found.'), findsNothing);
      await tester.tap(find.text('Retry'));
      await tester.pumpAndSettle();
      expect(find.byType(TopSetWorkoutTile), findsNWidgets(3));
      expect(find.textContaining('could not be loaded'), findsNothing);
    });
  });

  testWidgets('changing the athlete or exercise drops every earlier result',
      (WidgetTester tester) async {
    await fill('a', 60, weight: 111);
    await fill('b', 3, weight: 77);
    await log('b', daysBefore(5), [_row('other', 'Other', 55, 5)]);
    final gate = Completer<void>();
    reads.before = (path, nth) async {
      if (path == 'a/workouts' && nth == 2) await gate.future;
    };
    await show(tester, screen());
    await sortBy(tester, 'Sort by Top E1RM');
    expect(_rich('111 kg x 5'), findsWidgets);

    // Athlete A's second page is still loading.
    await tester.pumpWidget(screen(uid: 'b'));
    await tester.pumpAndSettle();
    gate.complete();
    await tester.pumpAndSettle();
    expect(_rich('111 kg'), findsNothing, reason: 'nothing of A\'s may show');
    expect(_rich('77 kg x 5'), findsNWidgets(3));
    expect(find.textContaining('Partial'), findsNothing);

    await tester.pumpWidget(screen(uid: 'b', id: 'other', name: 'Other'));
    await tester.pumpAndSettle();
    expect(_rich('55 kg x 5'), findsOneWidget);
    expect(_rich('77 kg'), findsNothing);

    // Closing the screen while a page loads must not cause an error.
    final slow = Completer<void>();
    reads.before = (_, __) => slow.future;
    await tester.pumpWidget(screen());
    await tester.pumpWidget(const SizedBox());
    slow.complete();
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });

  // ── N03: the bodyweight on each workout's own day ────────────────────────

  Map<String, dynamic> chin(num added, int reps) =>
      _row(_chin, _chinName, added, reps,
          extra: const <String, dynamic>{'setIndex': 0});

  group('weigh-ins', () {
    test('match a full lookup on every day, however the pages fall', () async {
      // Several weigh-ins a day, gaps, pounds, invalid weights and ties.
      final all = <BodyweightEntry>[];
      for (int i = 0; i < 160; i++) {
        if (i % 7 == 3) continue;
        for (int n = 0; n <= i % 3; n++) {
          final DateTime at = daysBefore(i).add(Duration(hours: 6 + n * 5));
          final num kg = i % 11 == 0 ? 0 : 70 + i * 0.1 + n;
          final String unit = i % 13 == 0 ? 'lb' : 'kg';
          final String tod = n == 1 ? 'am' : 'pm';
          await weigh('a', at, kg, tod: tod, unit: unit);
        }
      }
      final weights = inner.collection('users').doc('a').collection('weights');
      for (final d in (await weights.get()).docs) {
        final DateTime at = (d['timestamp'] as Timestamp).toDate();
        all.add(BodyweightEntry(
          weight: (d['weight'] as num).toDouble(),
          unit: d['unit'] as String,
          tod: d['tod'] as String,
          dateKey: bodyweightDateKeyOf(at),
          tsMillis: at.millisecondsSinceEpoch,
          id: d.id,
        ));
      }
      double? reference(DateTime day) =>
          pickBodyweightAsOf(all, bodyweightDateKeyOf(day))?.weightKg;

      for (final int pageSize in <int>[1, 2, 5, 50, 1000]) {
        final history = WeighInHistory(weights, pageSize: pageSize);
        for (final int day in <int>[0, 3, 40, 41, 100, 159, 170]) {
          await history.loadBackTo(daysBefore(day));
          for (int i = 0; i <= day; i++) {
            final answer = history.on(daysBefore(i));
            expect(answer.known, isTrue, reason: 'page $pageSize, day $i');
            expect(answer.kg, reference(daysBefore(i)),
                reason: 'page $pageSize, day $i');
          }
        }
        // Nothing on an earlier day than the first weigh-in is invented.
        expect(history.on(daysBefore(500)), (kg: null, known: true));
      }
    });

    test('only as many as needed are read, and a failed page can be retried',
        () async {
      for (int i = 0; i < 1500; i++) {
        await weigh('a', daysBefore(i), 80);
      }
      final weights = _HookedDb(inner, reads)
          .collection('users').doc('a').collection('weights');
      final history = WeighInHistory(weights);
      expect(history.on(newest), (kg: null, known: false));
      await history.loadBackTo(daysBefore(90));
      expect(history.documentsRead, 200, reason: 'one page. It used to be 1,000');
      expect(history.on(daysBefore(900)).known, isFalse);

      reads.before = (_, nth) async {
        if (nth == 3) throw Exception('offline');
      };
      await expectLater(history.loadBackTo(daysBefore(900)), throwsException);
      expect(history.on(daysBefore(900)).known, isFalse);
      await Future.wait(<Future<void>>[
        history.loadBackTo(daysBefore(900)),
        history.loadBackTo(daysBefore(300)),
      ]);
      expect(history.on(daysBefore(900)).kg, 80);
      expect(history.documentsRead, 1000, reason: 'nothing was read twice');
      expect(reads.documents['a/weights'], 1000);
    });

    testWidgets('an older winner is ranked at its own bodyweight, past 1,000 '
        'weigh-ins and 50 workouts', (WidgetTester tester) async {
      // Two weigh-ins a day for 600 days at 60 kg. Before that, 100 kg.
      for (int i = 0; i < 600; i++) {
        await weigh('a', daysBefore(i).add(const Duration(hours: 7)), 60,
            tod: 'am');
        await weigh('a', daysBefore(i).add(const Duration(hours: 19)), 61,
            tod: 'pm');
      }
      final DateTime winner = daysBefore(700);
      await weigh('a', daysBefore(702), 100);
      await weigh('a', daysBefore(699), 50); // later, so it must not be used
      // Before any weigh-in, so its E1RM can't be worked out.
      final DateTime unmeasured = daysBefore(800);
      final days = <DateTime, (num, int)>{
        for (int i = 0; i < 60; i++) daysBefore(i): (10, 5),
        winner: (10, 8),
        unmeasured: (12, 8),
      };
      for (final d in days.entries) {
        await log('a', d.key, [chin(d.value.$1, d.value.$2)]);
      }
      double reference(DateTime day, double bw) => topSetBodyweightMetrics(
            SetDetails(
                weight: days[day]!.$1.toDouble(),
                reps: days[day]!.$2,
                rir: 0,
                setIndex: 0),
            bw,
          ).addedE1rmKg!;
      // At the wrong bodyweight, it would not be the winner.
      expect(reference(winner, 100), greaterThan(reference(newest, 60)));

      PeriodizationModelUtils.setBodyweightHistory(uid: 'a', entries: [
        <String, dynamic>{'date': daysBefore(5000), 'weight': 90.0, 'unit': 'kg'},
      ]);
      await show(tester, screen(id: _chin, name: _chinName));
      expect(reads.documents['a/weights'], lessThanOrEqualTo(200));
      await sortBy(tester, 'Sort by Top E1RM');
      await tester.pumpAndSettle();

      expect(find.textContaining('Partial'), findsNothing);
      expect(
          _rich('E1RM: ${formatSignedTopSetWeightKg(reference(winner, 100), ExerciseWeightUnit.kg)}'),
          findsOneWidget);
      expect(tester.getTopLeft(tile(winner)).dy,
          lessThan(tester.getTopLeft(tile(newest)).dy));
      expect(
          find.descendant(
              of: tile(unmeasured), matching: _rich('— (BW not recorded)')),
          findsOneWidget);
      expect(reads.documents['a/weights'], 1202, reason: 'each was read once');

      // The complete history used for progression must not be replaced.
      expect(
          PeriodizationModelUtils.recordedBodyweightKgOnOrBefore(
              uid: 'a', asOf: daysBefore(4000)),
          90);
    });

    testWidgets('if they cannot be loaded, it says so and Retry fixes it',
        (WidgetTester tester) async {
      await log('a', newest, [chin(20, 5)]);
      await weigh('a', daysBefore(1), 80);
      bool broken = true;
      reads.before = (path, _) async {
        if (path == 'a/weights' && broken) throw Exception('offline');
      };
      await show(tester, screen(id: _chin, name: _chinName));
      await sortBy(tester, 'Sort by Top E1RM');
      await tester.pumpAndSettle();
      expect(find.text('Partial ranking: some weigh-ins could not be loaded.'),
          findsOneWidget);
      expect(_rich('— (BW not loaded)'), findsOneWidget);
      expect(_rich('BW not recorded'), findsNothing);

      broken = false;
      await tester.tap(find.text('Retry'));
      await tester.pumpAndSettle();
      expect(find.textContaining('Partial'), findsNothing);
      expect(_rich('BW not'), findsNothing);
      expect(_rich('E1RM: +'), findsOneWidget);
    });

    testWidgets('are not read for an exercise that does not need them',
        (WidgetTester tester) async {
      await fill('a', 2);
      await weigh('a', newest, 80);
      await show(tester, screen());
      await sortBy(tester, 'Sort by Top E1RM');
      await tester.pumpAndSettle();
      expect(reads.calls['a/weights'], isNull);
      expect(find.textContaining('Partial'), findsNothing);
    });
  });

  // ── N04: the same identity rules as Analytics ────────────────────────────

  group('Top Sets and Analytics agree', () {
    CatalogExercise entry(String id, String name,
            {ExerciseSource source = ExerciseSource.global}) =>
        CatalogExercise(
          id: id,
          name: name,
          category: 'Strength',
          bodyParts: const <String>['Chest'],
          bodyPart: 'Chest',
          source: source,
        );

    /// The weights Analytics includes for this exercise.
    Future<Set<double>> analytics(
        String? id, String name, List<CatalogExercise> catalogue) async {
      final docs = (await fetchAllPagesForQuery(inner
              .collection('users').doc('a').collection('workouts')
              .orderBy('date', descending: true)))
          .toList();
      final target = exerciseHistoryTarget(
        resolveExerciseSelection(
          deriveExerciseHistoryOptions(
            docs: docs,
            catalogNameById: {for (final c in catalogue) c.id: c.name},
            customIds: {
              for (final c in catalogue)
                if (c.source == ExerciseSource.custom) c.id.toLowerCase(),
            },
          ),
          id: id,
          name: name,
        ),
        id: id,
        name: name,
      );
      return {
        for (final w in deriveWorkoutsForExercise(
          docs: docs,
          targetId: target.id,
          targetName: target.name,
          targetLegacyNames: target.legacyNames,
          targetMemberIds: target.memberIds,
        ))
          for (final s in matchingSetsOf(w)) s.weight!,
      };
    }

    const String oldId = 'Bench Press, Barbell';
    final rows = <double, Map<String, dynamic>>{
      101: _row('AbCdEf', oldId, 101, 5),
      102: _row('abcdef', oldId, 102, 5), // the same id in other letter case
      103: _row(oldId, oldId, 103, 5), // an obsolete id that is just the name
      104: _row('second', 'Paused Bench', 104, 5),
      105: _row('third', 'Paused Bench', 105, 5), // same name, another id
      106: _row(null, 'Paused Bench', 106, 5), // could be either of those
      107: _row(null, oldId, 107, 5), // can only be the first exercise
    };
    final catalogue = <CatalogExercise>[
      entry('AbCdEf', oldId),
      entry('second', 'Paused Bench'),
      entry('third', 'Paused Bench', source: ExerciseSource.custom),
    ];

    for (final (String? id, String name, Set<double> expected)
        in <(String?, String, Set<double>)>[
      ('AbCdEf', oldId, {101, 102, 103, 107}),
      ('ABCDEF', oldId, {101, 102, 103, 107}),
      (oldId, oldId, {101, 102, 103, 107}),
      ('second', 'Paused Bench', {104}),
      ('third', 'Paused Bench', {105}),
      (null, 'Paused Bench', {106}),
    ]) {
      testWidgets('for $id, "$name"', (WidgetTester tester) async {
        int day = 0;
        for (final row in rows.values) {
          await log('a', daysBefore(day++), [row]);
        }
        expect(await analytics(id, name, catalogue), expected);
        await show(tester,
            screen(id: id, name: name, catalogue: (_) async => catalogue));
        for (final double weight in rows.keys) {
          expect(_rich('${weight.toInt()} kg x 5'),
              expected.contains(weight) ? findsOneWidget : findsNothing,
              reason: '$weight');
        }
      });
    }

    testWidgets('a later page can show that an older row is ambiguous',
        (WidgetTester tester) async {
      await fill('a', 49);
      await log('a', daysBefore(49), [_row(null, _benchName, 91, 5)]);
      await log('a', daysBefore(50), [_row('another', _benchName, 92, 5)]);
      await show(tester, screen());
      expect(_rich('91 kg x 5'), findsOneWidget);
      await sortBy(tester, 'Sort by Top E1RM');
      await tester.pumpAndSettle();
      expect(_rich('91 kg x 5'), findsNothing, reason: 'it could be either');
      expect(_rich('92 kg x 5'), findsNothing);
      expect(await analytics(_bench, _benchName, const []), {60});
    });

    testWidgets('the catalogue is read only when it could matter',
        (WidgetTester tester) async {
      int loads = 0;
      Future<List<CatalogExercise>> loader(String _) async {
        loads++;
        throw Exception('offline'); // stored names are used instead
      }

      await fill('a', 60);
      await show(tester, screen(catalogue: loader));
      await sortBy(tester, 'Sort by Top E1RM');
      await tester.pumpAndSettle();
      expect(loads, 0);

      await log('a', daysBefore(1), [_row(null, _benchName, 93, 5)]);
      await show(tester, screen(uid: 'nobody', catalogue: loader));
      await show(tester, screen(catalogue: loader));
      expect(loads, 1);
      expect(_rich('93 kg x 5'), findsOneWidget);
    });
  });

  // ── T04: what a full ranking costs ───────────────────────────────────────

  testWidgets('each document is read once, and a malformed set is skipped',
      (WidgetTester tester) async {
    await fill('a', 310);
    await inner.collection('users').doc('a').collection('workouts')
        .doc('2020-01-01').set(<String, dynamic>{
      'date': '2020-01-01',
      'exercises': <Object?>[
        <String, dynamic>{'exerciseId': _bench, 'name': _benchName},
        <String, dynamic>{
          'exerciseId': _bench, 'name': _benchName,
          'sets': <Object?>[
            null,
            <String, dynamic>{'weight': 150, 'reps': 5, 'rir': 0},
          ],
        },
      ],
    });
    await show(tester, screen());
    await sortBy(tester, 'Sort by Top E1RM');
    await tester.pumpAndSettle();
    expect(reads.calls['a/workouts'], 7);
    expect(reads.documents['a/workouts'], 311);
    expect(_rich('150 kg x 5'), findsOneWidget);
    expect(E1rmFormula.goodlift.estimate(150, 5, 0), isNotNull);
  });
}
