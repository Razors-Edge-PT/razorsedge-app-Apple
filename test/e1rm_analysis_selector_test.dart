// The temporary E1RM formula on Top Sets and Analytics, on the real screens.
//
// It must recalculate everything on screen from the recorded sets, and change
// nothing else: not the saved formula, not a stored workout. Closing and
// reopening the screen goes back to the saved formula.
//
// On 10 June the top set is 150 x 1 with GoodLift (150.0; 100 x 12 @ 2 is
// 146.5), but 100 x 12 @ 2 with Brzycki (156.5). 3 June is 140 x 4: 152.6 and
// 152.7. So the formula decides the top set AND which day ranks first.

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:fake_cloud_firestore/fake_cloud_firestore.dart';
import 'package:fl_chart/fl_chart.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:intl/intl.dart';
import 'package:localtest222/analytics_history_loader.dart';
import 'package:localtest222/e1rm.dart';
import 'package:localtest222/exercise_catalog.dart';
import 'package:localtest222/exercise_details_screen.dart';
import 'package:localtest222/exercise_formula_preferences.dart';
import 'package:localtest222/periodization_model_utils.dart';
import 'package:localtest222/top_sets_screen.dart';
import 'package:localtest222/user_context.dart';
import 'package:localtest222/workout_model.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

const String _uid = 'athlete';
const String _bench = 'bench';
const String _benchName = 'Bench Test';
const String _squat = 'squat';
const String _squatName = 'Squat Test';

Map<String, dynamic> _set(num w, int r, num rir) =>
    <String, dynamic>{'weight': w, 'reps': r, 'rir': rir};

Map<String, dynamic> _entry(
        String id, String name, List<Map<String, dynamic>> sets) =>
    <String, dynamic>{'exerciseId': id, 'name': name, 'sets': sets};

List<Map<String, dynamic>> get _later =>
    <Map<String, dynamic>>[_set(150, 1, 0), _set(100, 12, 2)];
List<Map<String, dynamic>> get _earlier =>
    <Map<String, dynamic>>[_set(140, 4, 0)];

Finder get _picker => find.byType(DropdownButton<E1rmFormula>);

E1rmFormula? _shown(WidgetTester tester) =>
    tester.widget<DropdownButton<E1rmFormula>>(_picker).value;

Finder _rich(String text) => find.textContaining(text, findRichText: true);

void main() {
  late FakeFirebaseFirestore db;
  late ExerciseFormulaPreferences prefs;

  setUp(() {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    db = FakeFirebaseFirestore();
    prefs = ExerciseFormulaPreferences(firestore: db);
    ExerciseFormulaPreferences.shared = prefs;
  });

  tearDown(() {
    PeriodizationModelUtils.clearHistorySnapshot();
    ExerciseFormulaPreferences.shared = ExerciseFormulaPreferences();
    prefs.dispose();
  });

  CollectionReference<Map<String, dynamic>> workouts() =>
      db.collection('users').doc(_uid).collection('workouts');

  Future<Map<String, dynamic>?> savedChoices() async => (await db
          .collection('users')
          .doc(_uid)
          .collection('block_planner')
          .doc('exercise_formulas')
          .get())
      .data();

  /// A page with one button that opens [screen], as every entry point does.
  Future<void> host(WidgetTester tester, Widget Function() screen) async {
    // Wide enough for the Top Sets heading in the test font, whose letters
    // are full squares. The heading row itself is unchanged.
    tester.view.physicalSize = const Size(800, 4000);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(MaterialApp(
      home: Builder(
        builder: (BuildContext context) => TextButton(
          onPressed: () => Navigator.of(context)
              .push(MaterialPageRoute<void>(builder: (_) => screen())),
          child: const Text('open'),
        ),
      ),
    ));
  }

  Future<void> open(WidgetTester tester) async {
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
  }

  Future<void> close(WidgetTester tester) async {
    tester.state<NavigatorState>(find.byType(Navigator)).pop();
    await tester.pumpAndSettle();
    expect(_picker, findsNothing, reason: 'the screen is closed');
  }

  Future<void> choose(WidgetTester tester, E1rmFormula formula) async {
    await tester.tap(_picker);
    await tester.pumpAndSettle();
    await tester.tap(find.text(formula.label).last);
    await tester.pumpAndSettle();
  }

  group('Top Sets', () {
    Future<void> log(String day, List<Map<String, dynamic>> sets,
            {String id = _bench, String name = _benchName}) =>
        workouts().doc(day).set(<String, dynamic>{
          'date': day,
          'exercises': <Map<String, dynamic>>[_entry(id, name, sets)],
        });

    Widget screen() => TopSetsScreen(
          firestore: db,
          exerciseName: _benchName,
          exerciseId: _bench,
          athleteUid: _uid,
          recentWorkouts: const <Workout>[],
        );

    Future<void> sortByE1rm(WidgetTester tester) async {
      await tester.tap(find.text('Sort'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Sort by Top E1RM'));
      await tester.pumpAndSettle();
    }

    double top(WidgetTester tester, String day) =>
        tester.getTopLeft(find.byKey(ValueKey<String>('top-set-workout-$day'))).dy;

    testWidgets('recalculates, reorders, and resets when reopened',
        (WidgetTester tester) async {
      await log('2026-06-10', _later);
      await log('2026-06-03', _earlier);
      final Map<String, Object?> before = <String, Object?>{
        for (final d in (await workouts().get()).docs) d.id: d.data(),
      };
      await host(tester, screen);
      await open(tester);

      expect(_shown(tester), E1rmFormula.goodlift);
      await sortByE1rm(tester);
      expect(_rich('150 kg x 1, RIR: 0.0 | E1RM: 150 kg'), findsOneWidget);
      expect(top(tester, '2026-06-03'), lessThan(top(tester, '2026-06-10')));

      await choose(tester, E1rmFormula.brzycki);
      expect(_rich('100 kg x 12, RIR: 2.0 | E1RM: 156.5 kg'), findsOneWidget);
      expect(_rich('150 kg x 1'), findsNothing);
      expect(top(tester, '2026-06-10'), lessThan(top(tester, '2026-06-03')));

      // Nothing outside this screen changed.
      expect(prefs.forExercise(_uid, _bench), E1rmFormula.goodlift);
      expect(await savedChoices(), isNull);
      expect(<String, Object?>{
        for (final d in (await workouts().get()).docs) d.id: d.data(),
      }, before);
      expect(officialE1rm(100, 12), closeTo(138.46, 0.001));

      await close(tester);
      await open(tester);
      expect(_shown(tester), E1rmFormula.goodlift);
      expect(_rich('150 kg x 1, RIR: 0.0 | E1RM: 150 kg'), findsOneWidget);
    });

    testWidgets('reopening returns to the SAVED formula, whatever it is',
        (WidgetTester tester) async {
      await log('2026-06-10', _later);
      await prefs.save(_uid, _bench, E1rmFormula.brzycki);
      await host(tester, screen);
      await open(tester);
      expect(_shown(tester), E1rmFormula.brzycki);

      await choose(tester, E1rmFormula.goodlift);
      expect(_rich('150 kg x 1'), findsOneWidget);
      await close(tester);
      await open(tester);
      expect(_shown(tester), E1rmFormula.brzycki);
      expect(_rich('100 kg x 12'), findsOneWidget);
      expect(await savedChoices(), <String, dynamic>{
        'byId': <String, dynamic>{_bench: 'brzycki'},
      });
    });

    testWidgets('a saved change elsewhere shows here, unless a temporary '
        'formula is in use', (WidgetTester tester) async {
      await log('2026-06-10', _later);
      await host(tester, screen);
      await open(tester);
      await prefs.save(_uid, _bench, E1rmFormula.brzycki);
      await tester.pumpAndSettle();
      expect(_shown(tester), E1rmFormula.brzycki);
      expect(_rich('100 kg x 12'), findsOneWidget);

      await choose(tester, E1rmFormula.goodlift);
      await prefs.save(_uid, _bench, E1rmFormula.epley);
      await tester.pumpAndSettle();
      expect(_shown(tester), E1rmFormula.goodlift);
      await close(tester);
      await open(tester);
      expect(_shown(tester), E1rmFormula.epley);
    });

    testWidgets('sorting by E1RM ranks every page, not just the first',
        (WidgetTester tester) async {
      // Three pages of other training sit in front of the best set.
      final DateTime newest = DateTime(2026, 6, 30);
      for (int i = 0; i < 120; i++) {
        final String day = DateFormat('yyyy-MM-dd')
            .format(newest.subtract(Duration(days: i)));
        await log(day, <Map<String, dynamic>>[_set(60, 5, 2)],
            id: i == 0 ? _bench : _squat,
            name: i == 0 ? _benchName : _squatName);
      }
      await log('2025-01-05', <Map<String, dynamic>>[_set(200, 3, 0)]);
      await host(tester, screen);
      await open(tester);
      expect(_rich('200 kg x 3'), findsNothing, reason: 'not loaded yet');

      await sortByE1rm(tester);
      expect(_rich('200 kg x 3'), findsOneWidget);
      expect(top(tester, '2025-01-05'), lessThan(top(tester, '2026-06-30')));
      expect(find.text('Load more'), findsNothing);
    });
  });

  group('Analytics', () {
    DateTime daysAgo(int n) {
      final DateTime now = DateTime.now();
      return DateTime(now.year, now.month, now.day - n);
    }

    RawWorkoutDoc doc(int n, List<Map<String, dynamic>> exercises) =>
        RawWorkoutDoc(id: 'd$n', date: daysAgo(n), exercises: exercises);

    List<RawWorkoutDoc> history() => <RawWorkoutDoc>[
          doc(2, <Map<String, dynamic>>[
            _entry(_bench, _benchName, _later),
            _entry(_squat, _squatName, <Map<String, dynamic>>[_set(180, 1, 0)]),
          ]),
          doc(9, <Map<String, dynamic>>[
            _entry(_bench, _benchName, _earlier),
          ]),
        ];

    CatalogExercise catalogued(String id, String name) => CatalogExercise(
          id: id,
          name: name,
          category: 'Strength',
          bodyParts: const <String>['Chest'],
          bodyPart: 'Chest',
          source: ExerciseSource.global,
        );

    Widget screen({String? exerciseId = _bench, String? name = _benchName}) =>
        ChangeNotifierProvider<UserContext>.value(
          value: UserContext(actorUid: _uid, isCoach: false),
          child: ExerciseDetailsScreen(
            exerciseId: exerciseId,
            exerciseName: name,
            historyFetcherForUid: (String uid) =>
                ({required DateTime since}) async =>
                    RawFetchResult.ok(history()),
            catalogLoaderForUid: (String uid) async => <CatalogExercise>[
              catalogued(_bench, _benchName),
              catalogued(_squat, _squatName),
            ],
          ),
        );

    /// The E1RM Trend line, oldest first.
    List<double> trend(WidgetTester tester) => <double>[
          for (final FlSpot s in tester
              .widgetList<LineChart>(find.byType(LineChart))
              .first
              .data
              .lineBarsData
              .first
              .spots)
            s.y,
        ];

    testWidgets('moves the trend line, top sets and E1RMs, and resets when '
        'reopened', (WidgetTester tester) async {
      await host(tester, screen);
      await open(tester);
      expect(_shown(tester), E1rmFormula.goodlift);
      expect(find.text('150 kg × 1, RIR 0.0 → E1RM: 150 kg'), findsOneWidget);
      expect(trend(tester)[0], closeTo(152.620132, 1e-5));
      expect(trend(tester)[1], closeTo(150, 1e-9));

      await choose(tester, E1rmFormula.brzycki);
      expect(
          find.text('100 kg × 12, RIR 2.0 → E1RM: 156.5 kg'), findsOneWidget);
      expect(find.text('150 kg × 1, RIR 0.0 → E1RM: 150 kg'), findsNothing);
      expect(trend(tester)[0], closeTo(152.727273, 1e-5));
      expect(trend(tester)[1], closeTo(156.521739, 1e-5));

      expect(prefs.forExercise(_uid, _bench), E1rmFormula.goodlift);
      expect(await savedChoices(), isNull);

      await close(tester);
      await open(tester);
      expect(_shown(tester), E1rmFormula.goodlift);
      expect(trend(tester)[1], closeTo(150, 1e-9));
    });

    testWidgets('each exercise opens with its own saved formula',
        (WidgetTester tester) async {
      await prefs.save(_uid, _squat, E1rmFormula.wathen);
      await host(tester, () => screen(exerciseId: null, name: null));
      await open(tester);

      Future<void> pick(String name) async {
        await tester
            .tap(find.byType(DropdownButton<ExerciseHistoryOption>));
        await tester.pumpAndSettle();
        await tester.tap(find.text(name).last);
        await tester.pumpAndSettle();
      }

      await pick(_benchName);
      expect(_shown(tester), E1rmFormula.goodlift);
      await choose(tester, E1rmFormula.epley);
      expect(_shown(tester), E1rmFormula.epley);

      await pick(_squatName);
      expect(_shown(tester), E1rmFormula.wathen,
          reason: 'the temporary formula belonged to the other exercise');
      await pick(_benchName);
      expect(_shown(tester), E1rmFormula.goodlift);
      expect(await savedChoices(), <String, dynamic>{
        'byId': <String, dynamic>{_squat: 'wathen'},
      });
    });

    testWidgets("changing athlete never carries the last one's formula over",
        (WidgetTester tester) async {
      await prefs.save('athlete-b', _bench, E1rmFormula.wathen);
      final UserContext user = UserContext(actorUid: 'coach', isCoach: true)
        ..switchAthlete(_uid);
      await host(
        tester,
        () => ChangeNotifierProvider<UserContext>.value(
          value: user,
          child: ExerciseDetailsScreen(
            exerciseId: _bench,
            exerciseName: _benchName,
            historyFetcherForUid: (String uid) =>
                ({required DateTime since}) async =>
                    RawFetchResult.ok(history()),
            catalogLoaderForUid: (String uid) async =>
                <CatalogExercise>[catalogued(_bench, _benchName)],
          ),
        ),
      );
      await open(tester);
      await choose(tester, E1rmFormula.epley);

      // Athlete B: the screen starts again with no exercise chosen.
      user.switchAthlete('athlete-b');
      await tester.pumpAndSettle();
      await tester.tap(find.byType(DropdownButton<ExerciseHistoryOption>));
      await tester.pumpAndSettle();
      await tester.tap(find.text(_benchName).last);
      await tester.pumpAndSettle();
      expect(_shown(tester), E1rmFormula.wathen, reason: "B's saved formula");

      // Back to A, who never saved one. Epley was only temporary.
      user.switchAthlete(_uid);
      await tester.pumpAndSettle();
      expect(_shown(tester), E1rmFormula.goodlift);
      expect(await savedChoices(), isNull);
      expect(prefs.forExercise(_uid, _bench), E1rmFormula.goodlift);
      expect(prefs.forExercise('athlete-b', _bench), E1rmFormula.wathen);
    });
  });
}
