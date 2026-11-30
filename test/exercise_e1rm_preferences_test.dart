// The saved E1RM formula: one choice per athlete and exercise, shared by the
// WES2 cog and Block Planner 2, kept in step across devices, and never a
// reason for a screen to hang or for someone else's choice to be used.

import 'dart:async';

import 'package:fake_cloud_firestore/fake_cloud_firestore.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/e1rm.dart';
import 'package:localtest222/exercise_formula_field.dart';
import 'package:localtest222/exercise_formula_preferences.dart';
import 'package:localtest222/periodization_model_utils.dart';
import 'package:localtest222/progression_history_store.dart';
import 'package:shared_preferences/shared_preferences.dart';

const String _uid = 'athlete';

/// Makes [prefs] the app's own for one test.
void _install(ExerciseFormulaPreferences prefs) {
  ExerciseFormulaPreferences.shared = prefs;
  addTearDown(() {
    PeriodizationModelUtils.clearHistorySnapshot();
    ExerciseFormulaPreferences.shared = ExerciseFormulaPreferences();
    prefs.dispose();
  });
}

Future<void> _settle() => Future<void>.delayed(Duration.zero);

void main() {
  test(
      'two devices share isolated exercise choices and rebuild daily winners '
      'from raw history', () async {
    final db = FakeFirebaseFirestore();
    final editor = ExerciseFormulaPreferences(firestore: db);
    final reader = ExerciseFormulaPreferences(firestore: db);
    ExerciseFormulaPreferences.shared = reader;
    addTearDown(() {
      PeriodizationModelUtils.clearHistorySnapshot();
      reader.dispose();
      editor.dispose();
      ExerciseFormulaPreferences.shared = ExerciseFormulaPreferences();
    });
    const uid = 'athlete';
    reader.watch(uid);
    expect(reader.forExercise(uid, 'bench'), E1rmFormula.goodlift);
    final raw = [
      {
        'date': '2026-06-01',
        'exercises': [
          {
            'id': 'Bench',
            'name': 'Bench',
            'sets': [
              {'weight': 150, 'reps': 1, 'e1rm': 9999},
              {'weight': 100, 'reps': 12, 'rir': 2, 'e1rm': 1},
            ]
          }
        ]
      }
    ];
    PeriodizationModelUtils.applyHistorySnapshot(uid: uid, workouts: raw);
    Map<String, dynamic> winner() =>
        PeriodizationModelUtils.resolveTopSetHistory(
                exerciseId: 'Bench',
                exerciseName: 'Bench',
                asOfDate: DateTime(2026, 6, 2))
            .single;
    expect(winner()['weight'], 150);
    final changed = reader.revision(uid);
    await Future.wait([
      editor.save(uid, 'Bench', E1rmFormula.brzycki),
      editor.save(uid, 'squat', E1rmFormula.wathen),
    ]);
    await Future<void>.delayed(Duration.zero);
    expect(reader.revision(uid), greaterThan(changed));
    expect(reader.forExercise(uid, 'Bench'), E1rmFormula.brzycki);
    expect(reader.forExercise(uid, 'squat'), E1rmFormula.wathen);
    expect(reader.forExercise('another', 'Bench'), E1rmFormula.goodlift);
    expect(winner()['weight'], 100);
    await editor.save(uid, 'Bench', E1rmFormula.goodlift);
    await Future<void>.delayed(Duration.zero);
    expect(winner()['weight'], 150);
    expect(reader.forExercise(uid, 'squat'), E1rmFormula.wathen);
    expect(officialE1rm(100, 12), lessThan(150));
  });

  test('one document holds only formula names, and block data is untouched',
      () async {
    final db = FakeFirebaseFirestore();
    final planner =
        db.collection('users').doc(_uid).collection('block_planner');
    await planner.doc('current_block').set({'blockId': 'b1'});
    final prefs = ExerciseFormulaPreferences(firestore: db);
    addTearDown(prefs.dispose);

    await prefs.save(_uid, ' AbC123 ', E1rmFormula.epley);
    await prefs.save(_uid, 'other', E1rmFormula.wathen);

    expect((await planner.doc('exercise_formulas').get()).data(), {
      'byId': {'abc123': 'epley', 'other': 'wathen'},
    });
    expect((await planner.doc('current_block').get()).data(), {'blockId': 'b1'});
    expect((await db.collection('users_public').get()).docs, isEmpty);
    expect(
        (await db
                .collection('users')
                .doc(_uid)
                .collection('planned_blocks')
                .get())
            .docs,
        isEmpty,
        reason: 'the choice belongs to the athlete, not to a block');
  });

  group('when the server cannot answer', () {
    test('an offline save applies here, then stops waiting', () async {
      final StreamController<Map<String, dynamic>?> local =
          StreamController<Map<String, dynamic>?>();
      addTearDown(local.close);
      final prefs = ExerciseFormulaPreferences(
        source: (_) => local.stream,
        // Firestore applies a write locally at once, but offline its future
        // never completes.
        writer: (_, Map<String, dynamic> data) {
          local.add(data);
          return Completer<void>().future;
        },
        saveWait: const Duration(milliseconds: 20),
      );
      _install(prefs);
      await prefs
          .save(_uid, 'bench', E1rmFormula.wathen)
          .timeout(const Duration(seconds: 2));
      expect(prefs.forExercise(_uid, 'bench'), E1rmFormula.wathen);
    });

    test('a refused save is reported; one refused later does nothing worse',
        () async {
      final prefs = ExerciseFormulaPreferences(
        source: (_) => const Stream<Map<String, dynamic>?>.empty(),
        writer: (String uid, _) async {
          if (uid == 'late') {
            await Future<void>.delayed(const Duration(milliseconds: 40));
          }
          throw StateError('permission-denied');
        },
        saveWait: const Duration(milliseconds: 10),
      );
      _install(prefs);
      await expectLater(prefs.save(_uid, 'bench', E1rmFormula.epley),
          throwsA(isA<StateError>()));
      await prefs.save('late', 'bench', E1rmFormula.epley);
      // An unhandled late error would fail this test.
      await Future<void>.delayed(const Duration(milliseconds: 80));
    });

    test('a missing athlete or exercise is never written', () {
      final prefs = ExerciseFormulaPreferences(
          firestore: FakeFirebaseFirestore());
      addTearDown(prefs.dispose);
      expect(() => prefs.save('', 'bench', E1rmFormula.epley),
          throwsArgumentError);
      expect(() => prefs.save(_uid, ' ', E1rmFormula.epley),
          throwsArgumentError);
    });

    test('losing access drops the choices, and a later watch starts again',
        () async {
      final List<StreamController<Map<String, dynamic>?>> streams =
          <StreamController<Map<String, dynamic>?>>[];
      final prefs = ExerciseFormulaPreferences(source: (_) {
        final c = StreamController<Map<String, dynamic>?>();
        streams.add(c);
        addTearDown(c.close);
        return c.stream;
      });
      _install(prefs);
      prefs.watch(_uid);
      prefs.watch(_uid);
      expect(streams, hasLength(1), reason: 'one watch per athlete');

      streams.single.add({
        'byId': {'bench': 'brzycki'}
      });
      await _settle();
      expect(prefs.forExercise(_uid, 'bench'), E1rmFormula.brzycki);
      final int before = prefs.revision(_uid);

      streams.single.addError(StateError('permission-denied'));
      await _settle();
      expect(prefs.forExercise(_uid, 'bench'), E1rmFormula.goodlift);
      expect(prefs.revision(_uid), greaterThan(before),
          reason: 'anything calculated from the old choice is out of date');

      prefs.watch(_uid);
      expect(streams, hasLength(2));
      streams.last.add({
        'byId': {'bench': 'epley'}
      });
      await _settle();
      expect(prefs.forExercise(_uid, 'bench'), E1rmFormula.epley);
    });

    test('unusable stored data falls back to GoodLift', () async {
      final Map<String, Object?> cases = <String, Object?>{
        'missing': null,
        'not a map': 'brzycki',
        'unknown name': {'bench': 'lander'},
        'wrong type': {'bench': 7},
      };
      for (final MapEntry<String, Object?> c in cases.entries) {
        final prefs = ExerciseFormulaPreferences(
            source: (_) => Stream<Map<String, dynamic>?>.value(
                <String, dynamic>{'byId': c.value}));
        await prefs.ready(_uid);
        expect(prefs.forExercise(_uid, 'bench'), E1rmFormula.goodlift,
            reason: c.key);
        prefs.dispose();
      }
    });
  });

  group('the first suggestion already uses the saved formula', () {
    setUp(() {
      SharedPreferences.setMockInitialValues(<String, Object>{});
      ProgressionHistoryStore.instance.debugReset();
    });
    tearDown(() {
      ProgressionHistoryStore.instance
        ..debugReset()
        ..debugServerFetch = null
        ..debugWeightsFetch = null;
    });

    test('loading history waits for it', () async {
      final StreamController<Map<String, dynamic>?> choices =
          StreamController<Map<String, dynamic>?>();
      addTearDown(choices.close);
      _install(ExerciseFormulaPreferences(source: (_) => choices.stream));
      final ProgressionHistoryStore store = ProgressionHistoryStore.instance
        ..debugWeightsFetch = ((_) async => <Map<String, dynamic>>[])
        ..debugServerFetch = ((_) async => <Map<String, dynamic>>[
              {
                'date': '2026-06-01',
                'exercises': [
                  {
                    'exerciseId': 'bench',
                    'name': 'Bench',
                    'sets': [
                      {'weight': 150.0, 'reps': 1, 'rir': 0.0},
                      {'weight': 100.0, 'reps': 12, 'rir': 2.0},
                    ]
                  }
                ]
              }
            ]);

      bool done = false;
      final Future<void> loaded =
          store.ensureHydrated(uid: _uid).then((_) => done = true);
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(done, isFalse, reason: 'history is in, the formula is not');

      choices.add({
        'byId': {'bench': 'brzycki'}
      });
      await loaded;
      expect(
          PeriodizationModelUtils.resolveTopSetHistory(
            exerciseId: 'bench',
            exerciseName: 'Bench',
            asOfDate: DateTime(2026, 6, 2),
          ).single['weight'],
          100.0,
          reason: 'Brzycki picks 100 x 12 @ 2; GoodLift picks 150 x 1');
    });

    test('but never for long, and a late choice still arrives', () async {
      final StreamController<Map<String, dynamic>?> choices =
          StreamController<Map<String, dynamic>?>();
      addTearDown(choices.close);
      final prefs = ExerciseFormulaPreferences(
        source: (_) => choices.stream,
        readyWait: const Duration(milliseconds: 20),
      );
      _install(prefs);
      int changes = 0;
      prefs.addListener(() => changes++);
      await prefs.ready(_uid).timeout(const Duration(seconds: 2));
      expect(prefs.forExercise(_uid, 'bench'), E1rmFormula.goodlift);
      expect(changes, 0);

      choices.add({
        'byId': {'bench': 'wathen'}
      });
      await _settle();
      expect(prefs.forExercise(_uid, 'bench'), E1rmFormula.wathen);
      expect(changes, 1, reason: 'screens are told to recalculate');
    });

    test('without Firebase, nothing waits', () async {
      final prefs = ExerciseFormulaPreferences();
      addTearDown(prefs.dispose);
      await prefs.ready(_uid).timeout(const Duration(milliseconds: 100));
      await prefs.ready(null);
      await prefs.ready('');
    });
  });

  group('the picker', () {
    Future<void> pump(WidgetTester tester, List<Widget> children) =>
        tester.pumpWidget(MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(child: Column(children: children)),
          ),
        ));

    Future<void> choose(
        WidgetTester tester, Key field, E1rmFormula formula) async {
      await tester.tap(find.descendant(
          of: find.byKey(field),
          matching: find.byType(DropdownButton<E1rmFormula>)));
      await tester.pumpAndSettle();
      await tester.tap(find.text(formula.label).last);
      await tester.pumpAndSettle();
    }

    E1rmFormula? shown(WidgetTester tester, Key field) => tester
        .widget<DropdownButton<E1rmFormula>>(find.descendant(
            of: find.byKey(field),
            matching: find.byType(DropdownButton<E1rmFormula>)))
        .value;

    testWidgets('both editors show and change the same saved choice',
        (WidgetTester tester) async {
      final db = FakeFirebaseFirestore();
      final prefs = ExerciseFormulaPreferences(firestore: db);
      _install(prefs);
      const Key planner = Key('planner');
      const Key cog = Key('cog');
      E1rmFormula? pending;
      await pump(tester, <Widget>[
        const ExerciseFormulaField(
            key: planner, uid: _uid, exerciseId: 'Bench'),
        StatefulBuilder(
          builder: (BuildContext context, StateSetter setState) =>
              ExerciseFormulaField(
            key: cog,
            uid: _uid,
            exerciseId: 'bench',
            selection: pending,
            onSelected: (E1rmFormula f) => setState(() => pending = f),
          ),
        ),
      ]);
      await tester.pumpAndSettle();
      expect(find.text('GoodLift (Default)'), findsNWidgets(2));
      expect(find.text(kFormulaSavedNowNote), findsOneWidget);
      expect(find.text(kFormulaEveryBlockNote), findsOneWidget);

      // Block Planner 2 saves straight away, and the cog follows.
      await choose(tester, planner, E1rmFormula.wathen);
      expect(prefs.forExercise(_uid, 'bench'), E1rmFormula.wathen);
      expect(shown(tester, cog), E1rmFormula.wathen);

      // The cog waits for its own Save.
      await choose(tester, cog, E1rmFormula.epley);
      expect(pending, E1rmFormula.epley);
      expect(prefs.forExercise(_uid, 'bench'), E1rmFormula.wathen);
      expect(shown(tester, planner), E1rmFormula.wathen);
    });

    testWidgets('a temporary choice never saves', (WidgetTester tester) async {
      final db = FakeFirebaseFirestore();
      final prefs = ExerciseFormulaPreferences(firestore: db);
      _install(prefs);
      E1rmFormula? picked;
      const Key field = Key('analysis');
      await pump(tester, <Widget>[
        ExerciseFormulaField(
          key: field,
          uid: _uid,
          exerciseId: 'bench',
          analysis: true,
          onSelected: (E1rmFormula f) => picked = f,
        ),
      ]);
      await tester.pumpAndSettle();
      expect(find.text(kFormulaAnalysisNote), findsOneWidget);
      await choose(tester, field, E1rmFormula.brzycki);
      expect(picked, E1rmFormula.brzycki);
      expect(prefs.forExercise(_uid, 'bench'), E1rmFormula.goodlift);
      expect(
          (await db
                  .collection('users')
                  .doc(_uid)
                  .collection('block_planner')
                  .get())
              .docs,
          isEmpty);
    });

    testWidgets('a refused save says so', (WidgetTester tester) async {
      _install(ExerciseFormulaPreferences(
        source: (_) => const Stream<Map<String, dynamic>?>.empty(),
        writer: (_, __) async => throw StateError('permission-denied'),
      ));
      const Key field = Key('field');
      await pump(tester, const <Widget>[
        ExerciseFormulaField(key: field, uid: _uid, exerciseId: 'bench'),
      ]);
      await choose(tester, field, E1rmFormula.epley);
      expect(find.text('Could not save the E1RM formula.'), findsOneWidget);
      expect(shown(tester, field), E1rmFormula.goodlift);
    });

    testWidgets('with no athlete or exercise to save for, it is disabled',
        (WidgetTester tester) async {
      _install(
          ExerciseFormulaPreferences(firestore: FakeFirebaseFirestore()));
      await pump(tester, const <Widget>[
        ExerciseFormulaField(uid: null, exerciseId: 'bench'),
        ExerciseFormulaField(uid: _uid, exerciseId: null),
      ]);
      await tester.pumpAndSettle();
      for (final DropdownButton<E1rmFormula> d
          in tester.widgetList<DropdownButton<E1rmFormula>>(
              find.byType(DropdownButton<E1rmFormula>))) {
        expect(d.onChanged, isNull);
      }
    });
  });
}
