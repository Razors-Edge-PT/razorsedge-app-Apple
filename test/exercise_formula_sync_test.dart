// A formula change the server refuses after its screen has moved on. The app
// must say so once, to whoever made it, even after a restart.

import 'dart:async';
import 'dart:convert';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/e1rm.dart';
import 'package:localtest222/exercise_formula_preferences.dart';
import 'package:localtest222/exercise_formula_sync_scope.dart';

class _Log extends FormulaChangeLog {
  _Log([this.json]);
  String? json;
  bool broken = false;

  /// Holds back [read] until it completes.
  Completer<void>? gate;

  @override
  Future<String?> read() async {
    await gate?.future;
    if (broken) throw StateError('storage');
    return json;
  }

  @override
  Future<void> write(String? json) async {
    if (broken) throw StateError('storage');
    this.json = json;
  }
}

FirebaseException _denied() =>
    FirebaseException(plugin: 'cloud_firestore', code: 'permission-denied');

Map<String, dynamic> _doc(String id, String formula) => <String, dynamic>{
      'byId': <String, dynamic>{id: formula}
    };

void main() {
  late Map<String, StreamController<FormulaSnapshot>> results;
  late Map<String, int> listens;
  late List<Completer<void>> writes;
  late String? signedIn;

  setUp(() {
    results = <String, StreamController<FormulaSnapshot>>{};
    listens = <String, int>{};
    writes = <Completer<void>>[];
    signedIn = 'amy';
  });

  ExerciseFormulaPreferences start(_Log log) {
    final ExerciseFormulaPreferences prefs = ExerciseFormulaPreferences(
      snapshots: (String uid) {
        listens[uid] = (listens[uid] ?? 0) + 1;
        return (results[uid] = StreamController<FormulaSnapshot>()).stream;
      },
      writer: (_, __) {
        writes.add(Completer<void>());
        return writes.last.future;
      },
      actor: () => signedIn,
      changeLog: log,
      saveWait: const Duration(milliseconds: 20),
    );
    ExerciseFormulaPreferences.shared = prefs;
    addTearDown(() {
      ExerciseFormulaPreferences.shared = ExerciseFormulaPreferences();
      prefs.dispose();
    });
    return prefs;
  }

  Future<void> settle() => Future<void>.delayed(const Duration(milliseconds: 5));

  test('a change is queued only once its save has stopped waiting', () async {
    final _Log log = _Log();
    final ExerciseFormulaPreferences prefs = start(log);
    final Future<FormulaSave> save =
        prefs.save('amy', 'Bench', E1rmFormula.epley, exerciseName: 'Bench');
    expect(prefs.isQueued('amy', 'bench'), isFalse, reason: 'on its way');
    expect(await save, FormulaSave.queued);
    expect(prefs.isQueued('amy', 'BENCH'), isTrue);
    expect(prefs.isQueued('amy', 'squat'), isFalse);
    expect(prefs.isQueued('bea', 'bench'), isFalse);
    await settle();
    expect(jsonDecode(log.json!)['waiting'], hasLength(1));

    writes.single.complete();
    await settle();
    expect(prefs.isQueued('amy', 'bench'), isFalse);
    expect(prefs.takeRefusal(), isNull);
    expect(log.json, isNull, reason: 'nothing is left behind');

    writes.clear();
    final Future<FormulaSave> quick =
        prefs.save('amy', 'bench', E1rmFormula.wathen);
    writes.single.complete();
    expect(await quick, FormulaSave.saved);
  });

  test('a late refusal is reported once, and only to whoever made the change',
      () async {
    final ExerciseFormulaPreferences prefs = start(_Log());
    signedIn = 'coach';
    expect(
        await prefs.save('amy', 'bench', E1rmFormula.epley,
            exerciseName: 'Bench Press'),
        FormulaSave.queued);
    writes.single.completeError(_denied());
    await settle();

    signedIn = 'amy';
    expect(prefs.takeRefusal(), isNull, reason: 'someone else is signed in');
    signedIn = 'coach';
    final FormulaChange refused = prefs.takeRefusal()!;
    expect(refused.uid, 'amy');
    expect(refused.formula, E1rmFormula.epley);
    expect(
        refused.refusalMessage,
        "Your change to an athlete's E1RM formula for Bench Press was not "
        'saved. You may no longer have access to that athlete.');
    expect(prefs.takeRefusal(), isNull);
  });

  test('a refusal the caller was told about is not reported again', () async {
    final ExerciseFormulaPreferences prefs = start(_Log());
    final Future<FormulaSave> save =
        prefs.save('amy', 'bench', E1rmFormula.epley);
    writes.single.completeError(_denied());
    await expectLater(save, throwsA(isA<FirebaseException>()));
    expect(prefs.takeRefusal(), isNull);
    expect(prefs.isQueued('amy', 'bench'), isFalse);
  });

  test('only the newest change to an exercise counts', () async {
    final ExerciseFormulaPreferences prefs = start(_Log());
    await prefs.save('amy', 'bench', E1rmFormula.epley);
    await prefs.save('amy', 'bench', E1rmFormula.wathen);
    await prefs.save('amy', 'squat', E1rmFormula.brzycki);
    writes[0].completeError(_denied());
    await settle();
    expect(prefs.takeRefusal(), isNull, reason: 'a newer one replaced it');
    expect(prefs.isQueued('amy', 'bench'), isTrue);
    writes[1].complete();
    writes[2].completeError(_denied());
    await settle();
    expect(prefs.isQueued('amy', 'bench'), isFalse);
    expect(prefs.takeRefusal()!.exerciseId, 'squat');

    // Choosing again clears an old notice for that exercise.
    await prefs.save('amy', 'bench', E1rmFormula.epley);
    writes[3].completeError(_denied());
    await settle();
    await prefs.save('amy', 'bench', E1rmFormula.wathen);
    expect(prefs.takeRefusal(), isNull);
  });

  group('after a restart', () {
    Future<_Log> offlineChange(E1rmFormula formula,
        {String actor = 'amy'}) async {
      final _Log log = _Log();
      signedIn = actor;
      final ExerciseFormulaPreferences first = start(log);
      await first.save('amy', 'bench', formula, exerciseName: 'Bench Press');
      await settle();
      return _Log(log.json);
    }

    test('an accepted change is settled without a notice', () async {
      final _Log log = await offlineChange(E1rmFormula.epley);
      final ExerciseFormulaPreferences prefs = start(log);
      await prefs.resume();
      expect(prefs.isQueued('amy', 'bench'), isTrue);
      results['amy']!.add((data: _doc('bench', 'epley'), confirmed: false));
      await settle();
      expect(prefs.isQueued('amy', 'bench'), isTrue, reason: 'not sent yet');
      results['amy']!.add((data: _doc('bench', 'epley'), confirmed: true));
      await settle();
      expect(prefs.isQueued('amy', 'bench'), isFalse);
      expect(prefs.takeRefusal(), isNull);
      expect(log.json, isNull);
    });

    test('a refused change is reported, and the old choice is back', () async {
      final _Log log = await offlineChange(E1rmFormula.epley);
      ExerciseFormulaPreferences prefs = start(log);
      await prefs.resume();
      results['amy']!.add((data: _doc('bench', 'epley'), confirmed: false));
      await settle();
      expect(prefs.forExercise('amy', 'bench'), E1rmFormula.epley);
      results['amy']!.add((data: _doc('bench', 'wathen'), confirmed: true));
      await settle();
      expect(prefs.forExercise('amy', 'bench'), E1rmFormula.wathen);
      expect(prefs.isQueued('amy', 'bench'), isFalse);

      // Closed before it was shown: it is still there next time.
      prefs = start(_Log(log.json));
      await prefs.resume();
      expect(
          prefs.takeRefusal()!.refusalMessage,
          'Your E1RM formula change for Bench Press was not saved. Your '
          'previous choice is still in use.');
      expect(prefs.takeRefusal(), isNull);
    });

    test('a coach who has lost access is told, and nothing stays in use',
        () async {
      final _Log log =
          await offlineChange(E1rmFormula.epley, actor: 'coach');
      final ExerciseFormulaPreferences prefs = start(log);
      await prefs.resume();
      results['amy']!.add((data: _doc('bench', 'epley'), confirmed: false));
      await settle();
      results['amy']!.addError(_denied());
      await settle();
      expect(prefs.forExercise('amy', 'bench'), E1rmFormula.goodlift);
      expect(prefs.isQueued('amy', 'bench'), isFalse);
      expect(prefs.takeRefusal()!.refusalMessage,
          contains('You may no longer have access to that athlete.'));
    });

    test('signing out, or a lost connection, is not a refusal', () async {
      final _Log log = await offlineChange(E1rmFormula.epley);
      final ExerciseFormulaPreferences prefs = start(log);
      await prefs.resume();
      results['amy']!.addError(
          FirebaseException(plugin: 'cloud_firestore', code: 'unavailable'));
      await settle();
      expect(prefs.takeRefusal(), isNull);
      expect(prefs.isQueued('amy', 'bench'), isTrue);

      prefs.watch('amy');
      signedIn = null;
      results['amy']!.addError(_denied());
      await settle();
      signedIn = 'amy';
      expect(prefs.takeRefusal(), isNull, reason: 'nobody was signed in');
      expect(prefs.isQueued('amy', 'bench'), isTrue);
    });

    // An open screen is already watching the athlete, and the server's answer
    // arrives before the log has been read. There is never another result.
    group('and the answer comes before the log is read', () {
      Future<(ExerciseFormulaPreferences, _Log, Future<void>)> openScreen({
        String actor = 'amy',
      }) async {
        final _Log log = await offlineChange(E1rmFormula.epley, actor: actor);
        log.gate = Completer<void>();
        results.clear();
        listens.clear();
        final ExerciseFormulaPreferences prefs = start(log);
        prefs.watch('amy'); // the screen
        return (prefs, log, prefs.resume());
      }

      Future<void> readLog(_Log log, Future<void> resumed) async {
        log.gate!.complete();
        await resumed;
        await settle();
      }

      test('an accepted change is settled, once and with no notice', () async {
        final (prefs, log, resumed) = await openScreen();
        results['amy']!.add((data: _doc('bench', 'epley'), confirmed: true));
        await settle();
        int announced = 0;
        prefs.syncChanges.addListener(() => announced++);
        await readLog(log, resumed);
        expect(prefs.isQueued('amy', 'bench'), isFalse);
        expect(prefs.takeRefusal(), isNull);
        expect(log.json, isNull, reason: 'nothing is left behind');
        expect(announced, greaterThan(0), reason: 'the screens are told');
        announced = 0;
        await prefs.resume();
        await settle();
        expect(announced, 0, reason: 'it is settled only once');
      });

      test('a refused change is reported once, with the old choice back',
          () async {
        final (prefs, log, resumed) = await openScreen();
        results['amy']!.add((data: _doc('bench', 'wathen'), confirmed: true));
        await settle();
        await readLog(log, resumed);
        expect(prefs.isQueued('amy', 'bench'), isFalse);
        expect(prefs.forExercise('amy', 'bench'), E1rmFormula.wathen);
        expect(prefs.takeRefusal()!.formula, E1rmFormula.epley);
        await prefs.resume();
        expect(prefs.takeRefusal(), isNull);
        await settle();
        expect(log.json, isNull);
      });

      test('a cached or unsent result is never an answer', () async {
        for (final bool confirmedFirst in <bool>[false, true]) {
          final (prefs, log, resumed) = await openScreen();
          if (confirmedFirst) {
            results['amy']!
                .add((data: _doc('bench', 'wathen'), confirmed: true));
            await settle();
          }
          // Only the latest result counts, and this one is not confirmed.
          results['amy']!.add((data: _doc('bench', 'epley'), confirmed: false));
          await settle();
          await readLog(log, resumed);
          expect(prefs.isQueued('amy', 'bench'), isTrue,
              reason: 'confirmed first: $confirmedFirst');
          expect(prefs.takeRefusal(), isNull);
          results['amy']!.add((data: _doc('bench', 'epley'), confirmed: true));
          await settle();
          expect(prefs.isQueued('amy', 'bench'), isFalse);
          expect(prefs.takeRefusal(), isNull);
        }
      });

      // CR08.a: the coach has lost access to Amy. The server says so before
      // the log of the coach's earlier change has been read, and the watch
      // started afterwards never answers.
      test('a definitive refusal settles the change once, for its author only',
          () async {
        final (prefs, log, resumed) = await openScreen(actor: 'coach');
        signedIn = 'coach';
        results['amy']!.addError(_denied());
        await settle();
        await readLog(log, resumed);
        expect(listens['amy'], 2, reason: 'a second watch, which stays silent');
        expect(prefs.isQueued('amy', 'bench'), isFalse, reason: 'settled');
        await settle();
        expect(jsonDecode(log.json!)['waiting'], isEmpty, reason: 'durably');
        expect(jsonDecode(log.json!)['refused'], hasLength(1));

        // Nobody else is told, and its author is told once, even after a
        // restart before they saw it.
        signedIn = 'amy';
        expect(prefs.takeRefusal(), isNull);
        signedIn = 'coach';
        final ExerciseFormulaPreferences again = start(_Log(log.json));
        await again.resume();
        await settle();
        expect(again.isQueued('amy', 'bench'), isFalse);
        final FormulaChange? refusal = again.takeRefusal();
        expect(refusal?.uid, 'amy');
        expect(refusal?.formula, E1rmFormula.epley);
        expect(refusal!.refusalMessage,
            contains('You may no longer have access to that athlete.'));
        expect(again.takeRefusal(), isNull);
        await again.resume();
        await settle();
        expect(again.takeRefusal(), isNull, reason: 'exactly once');
      });

      test('a temporary failure before the log is read leaves the change waiting',
          () async {
        final (prefs, log, resumed) = await openScreen(actor: 'coach');
        signedIn = 'coach';
        results['amy']!.addError(
            FirebaseException(plugin: 'cloud_firestore', code: 'unavailable'));
        await settle();
        await readLog(log, resumed);
        expect(prefs.isQueued('amy', 'bench'), isTrue);
        expect(prefs.takeRefusal(), isNull);
        await settle();
        expect(jsonDecode(log.json!)['waiting'], hasLength(1));
      });

      test("one person's answer never settles another person's change",
          () async {
        final (prefs, log, resumed) = await openScreen(actor: 'coach');
        signedIn = 'amy';
        results['amy']!.add((data: _doc('bench', 'wathen'), confirmed: true));
        await settle();
        signedIn = 'coach';
        await readLog(log, resumed);
        expect(prefs.isQueued('amy', 'bench'), isTrue);
        expect(prefs.takeRefusal(), isNull);
        results['amy']!.add((data: _doc('bench', 'epley'), confirmed: true));
        await settle();
        expect(prefs.isQueued('amy', 'bench'), isFalse);
        expect(prefs.takeRefusal(), isNull);
      });

      test('an answer from before the connection failed no longer counts',
          () async {
        final (prefs, log, resumed) = await openScreen();
        results['amy']!.add((data: _doc('bench', 'wathen'), confirmed: true));
        await settle();
        results['amy']!.addError(
            FirebaseException(plugin: 'cloud_firestore', code: 'unavailable'));
        await settle();
        results.clear();
        await readLog(log, resumed);
        expect(prefs.isQueued('amy', 'bench'), isTrue);
        expect(prefs.takeRefusal(), isNull);
        expect(results.keys, <String>['amy'], reason: 'it watches again');
        results['amy']!.add((data: _doc('bench', 'wathen'), confirmed: true));
        await settle();
        expect(prefs.takeRefusal()!.formula, E1rmFormula.epley);
      });
    });

    test("another person's changes are kept, but never followed up or shown",
        () async {
      final _Log log = await offlineChange(E1rmFormula.epley);
      signedIn = 'bea';
      final ExerciseFormulaPreferences prefs = start(log);
      results.clear();
      await prefs.resume();
      expect(results, isEmpty);
      expect(prefs.isQueued('amy', 'bench'), isFalse);
      signedIn = 'amy';
      await prefs.resume();
      expect(results.keys, <String>['amy']);
      expect(prefs.isQueued('amy', 'bench'), isTrue);
    });

    test('a choice made before the earlier ones are read is kept, not replaced',
        () async {
      final _Log log = await offlineChange(E1rmFormula.epley);
      writes.clear();
      final ExerciseFormulaPreferences prefs = start(log);
      final Future<FormulaSave> save =
          prefs.save('amy', 'bench', E1rmFormula.wathen);
      await prefs.resume();
      await save;
      await settle();
      final List<dynamic> waiting =
          jsonDecode(log.json!)['waiting'] as List<dynamic>;
      expect(waiting, hasLength(1));
      expect((waiting.single as Map)['formula'], 'wathen');
      results['amy']!.add((data: _doc('bench', 'wathen'), confirmed: true));
      await settle();
      expect(prefs.isQueued('amy', 'bench'), isTrue,
          reason: 'its own write decides, not a result');
      writes.single.complete();
      await settle();
      expect(log.json, isNull);
    });

    test('damaged or unavailable storage never stops a save', () async {
      for (final String json in <String>[
        'not json',
        '[]',
        '{"waiting":5,"refused":[1,{"actor":2},{"uid":"x"}]}',
      ]) {
        final ExerciseFormulaPreferences prefs = start(_Log(json));
        await prefs.resume();
        expect(prefs.takeRefusal(), isNull, reason: json);
      }
      writes.clear();
      final ExerciseFormulaPreferences prefs = start(_Log()..broken = true);
      await prefs.resume();
      final Future<FormulaSave> save =
          prefs.save('amy', 'bench', E1rmFormula.epley);
      writes.single.complete();
      expect(await save, FormulaSave.saved);
    });
  });

  group('the notice', () {
    Future<void> pumpApp(WidgetTester tester) => tester.pumpWidget(
          const MaterialApp(
            home: FormulaSyncScope(child: Scaffold(body: Text('home'))),
          ),
        );

    String refusedLog(List<String> names) => jsonEncode(<String, dynamic>{
          'refused': <dynamic>[
            for (final String name in names)
              FormulaChange(
                actor: 'amy',
                uid: 'amy',
                exerciseId: name.toLowerCase(),
                formula: E1rmFormula.epley,
                exerciseName: name,
              ).toJson(),
          ],
        });

    testWidgets('each refused change is shown once', (WidgetTester tester) async {
      final _Log log = _Log(refusedLog(<String>['Bench', 'Squat']));
      start(log);
      await pumpApp(tester);
      await tester.pump();
      await tester.pump();
      final Finder bench = find.textContaining('change for Bench was not saved');
      final Finder squat = find.textContaining('change for Squat was not saved');
      expect(bench, findsOneWidget);
      // A notice's 10 seconds start only when it has finished opening.
      await tester.pumpAndSettle();
      expect(bench, findsOneWidget);
      expect(squat, findsNothing);
      await tester.pump(const Duration(seconds: 11));
      await tester.pumpAndSettle();
      expect(bench, findsNothing);
      expect(squat, findsOneWidget);
      await tester.pump(const Duration(seconds: 11));
      await tester.pumpAndSettle();
      expect(find.byType(SnackBar), findsNothing);
      await tester.pump(const Duration(seconds: 11));
      await tester.pumpAndSettle();
      expect(find.byType(SnackBar), findsNothing, reason: 'once each');
      expect(log.json, isNull);
    });

    testWidgets('it waits until the app is open', (WidgetTester tester) async {
      tester.binding
          .handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      final _Log log = _Log(refusedLog(<String>['Bench']));
      start(log);
      await pumpApp(tester);
      await tester.pump();
      await tester.pump();
      expect(find.byType(SnackBar), findsNothing);
      expect(log.json, isNotNull, reason: 'it is not lost');
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
      await tester.pump();
      expect(find.textContaining('change for Bench was not saved'),
          findsOneWidget);
    });

    testWidgets('a refusal while the app is open is shown straight away',
        (WidgetTester tester) async {
      final ExerciseFormulaPreferences prefs = start(_Log());
      await pumpApp(tester);
      FormulaSave? result;
      unawaited(prefs
          .save('amy', 'bench', E1rmFormula.epley, exerciseName: 'Bench')
          .then((FormulaSave r) => result = r));
      await tester.pump(const Duration(milliseconds: 30));
      expect(result, FormulaSave.queued);
      expect(find.byType(SnackBar), findsNothing);
      writes.single.completeError(_denied());
      await tester.pump();
      await tester.pump();
      await tester.pump();
      expect(find.textContaining('change for Bench was not saved'),
          findsOneWidget);
    });
  });
}
