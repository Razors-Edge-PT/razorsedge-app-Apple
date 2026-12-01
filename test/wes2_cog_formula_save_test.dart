// Saving an E1RM formula from the real WES2 cog. A formula-only change must
// work offline, and every other outcome must be described truthfully.

import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:fake_cloud_firestore/fake_cloud_firestore.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/WES2_plan_service.dart';
import 'package:localtest222/WES2_widgets/WES2_exercise_settings_dialog.dart';
import 'package:localtest222/e1rm.dart';
import 'package:localtest222/exercise_formula_field.dart';
import 'package:localtest222/exercise_formula_preferences.dart';
import 'package:localtest222/wes2_exercise_settings_patch.dart';

const String _uid = 'athlete';
const String _block = 'block1';
const String _bench = 'benchId';

/// The real service, which can fail like an offline transaction.
class _PlanService extends FirestoreWes2PlanService {
  _PlanService(FakeFirebaseFirestore db) : super(firestore: db);

  int saves = 0;
  bool offline = false;

  @override
  Future<Map<String, dynamic>> saveExerciseSettings({
    required String uid,
    required String blockId,
    required String exerciseId,
    required ExerciseSettingsPatch patch,
  }) {
    saves += 1;
    if (offline) {
      throw FirebaseException(plugin: 'cloud_firestore', code: 'unavailable');
    }
    return super.saveExerciseSettings(
        uid: uid, blockId: blockId, exerciseId: exerciseId, patch: patch);
  }
}

/// Keeps the change log in memory, so a test can restart the app.
class _Log extends FormulaChangeLog {
  _Log();
  String? json;

  @override
  Future<String?> read() async => json;

  @override
  Future<void> write(String? json) async => this.json = json;
}

/// One device's saved-formula document.
class _Server {
  final StreamController<FormulaSnapshot> _results =
      StreamController<FormulaSnapshot>.broadcast();
  Map<String, dynamic> local = <String, dynamic>{};

  /// What each write does: null = the server never answers.
  Future<void> Function()? onWrite = () async {};
  int writes = 0;

  Future<void> write(String uid, Map<String, dynamic> data) {
    writes += 1;
    final Map<String, dynamic> before = local;
    local = <String, dynamic>{
      'byId': <String, dynamic>{
        ...?(local['byId'] as Map<String, dynamic>?),
        ...data['byId'] as Map<String, dynamic>,
      },
    };
    _results.add((data: local, confirmed: false));
    final Future<void> Function()? answer = onWrite;
    if (answer == null) return Completer<void>().future;
    return answer().catchError((Object e) {
      // Firestore puts back the old value when the server refuses.
      local = before;
      _results.add((data: local, confirmed: true));
      throw e;
    });
  }

  ExerciseFormulaPreferences install(_Log log) {
    final ExerciseFormulaPreferences prefs = ExerciseFormulaPreferences(
      snapshots: (_) => _results.stream,
      writer: write,
      actor: () => _uid,
      changeLog: log,
      saveWait: const Duration(milliseconds: 500),
    );
    ExerciseFormulaPreferences.shared = prefs;
    addTearDown(() {
      ExerciseFormulaPreferences.shared = ExerciseFormulaPreferences();
      prefs.dispose();
    });
    return prefs;
  }
}

Future<FakeFirebaseFirestore> _seed() async {
  final FakeFirebaseFirestore db = FakeFirebaseFirestore();
  await db
      .collection('users')
      .doc(_uid)
      .collection('planned_blocks')
      .doc(_block)
      .set(<String, dynamic>{
    'exerciseSettings': <String, dynamic>{
      _bench: <String, dynamic>{
        'periodizationModel': 'DUP, By Exposure',
        'rirModel': 'Static RIR',
        'progressionModel': 'Smart Progression',
        'weeklyFrequency': 2,
        'defaultSets': 3,
        'increments': <String, dynamic>{'primary': 2.5},
        'repTargets': <String, dynamic>{
          'week1': <String, dynamic>{'instance1': '8 x 3', 'instance2': '6 x 3'}
        },
        'rirPlan': <String, dynamic>{
          'week1': <String, dynamic>{
            'session1': <String, dynamic>{
              'set1': <String, dynamic>{'rir': '2'}
            },
          },
        },
      },
    },
  });
  return db;
}

Future<Map<String, dynamic>?> _blockOf(FakeFirebaseFirestore db) async =>
    (await db
            .collection('users')
            .doc(_uid)
            .collection('planned_blocks')
            .doc(_block)
            .get())
        .data();

void main() {
  /// What the dialog returned: 'open', or the popped value.
  late Object? result;

  Future<void> open(WidgetTester tester, _PlanService service) async {
    tester.view.physicalSize = const Size(1200, 2600);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    result = 'open';
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: Builder(
          builder: (BuildContext context) => TextButton(
            onPressed: () async {
              result = await showDialog<bool>(
                context: context,
                builder: (_) => Wes2ExerciseSettingsDialog(
                  uid: _uid,
                  blockId: _block,
                  exerciseId: _bench,
                  exerciseName: 'Bench Press',
                  weekIndex: 0,
                  dayIndex: 0,
                  totalBlockWeeks: 4,
                  planService: service,
                ),
              );
            },
            child: const Text('open the cog'),
          ),
        ),
      ),
    ));
    await tester.tap(find.text('open the cog'));
    await tester.pumpAndSettle();
    expect(find.text('Save'), findsOneWidget);
  }

  Future<void> choose(WidgetTester tester, E1rmFormula formula) async {
    final Finder picker = find.byType(DropdownButton<E1rmFormula>);
    await tester.ensureVisible(picker);
    await tester.tap(picker);
    await tester.pumpAndSettle();
    await tester.tap(find.text(formula.label).last);
    await tester.pumpAndSettle();
  }

  Future<void> setPrimaryIncrement(WidgetTester tester, String text) async {
    final Finder field = find.ancestor(
        of: find.text('Primary Increment'), matching: find.byType(TextField));
    await tester.ensureVisible(field);
    await tester.enterText(field, text);
    await tester.pumpAndSettle();
  }

  Future<void> tap(WidgetTester tester, String button) async {
    await tester.tap(find.text(button));
    await tester.pump(const Duration(milliseconds: 600)); // past saveWait
    await tester.pumpAndSettle();
  }

  testWidgets(
      'a formula-only change saves offline, survives a restart and syncs',
      (WidgetTester tester) async {
    final FakeFirebaseFirestore db = await _seed();
    final Map<String, dynamic>? before = await _blockOf(db);
    final _PlanService service = _PlanService(db)..offline = true;
    final _Server server = _Server()..onWrite = null; // no connection
    final _Log log = _Log();
    ExerciseFormulaPreferences prefs = server.install(log);

    await open(tester, service);
    await choose(tester, E1rmFormula.epley);
    await tap(tester, 'Save');
    expect(result, true);
    expect(service.saves, 0, reason: 'the block is never touched');
    expect(await _blockOf(db), before);
    expect(prefs.forExercise(_uid, _bench), E1rmFormula.epley);
    expect(find.textContaining('saved on this device'), findsOneWidget);

    // Opening it again shows the choice, and that it has not been sent.
    await open(tester, service);
    expect(find.text(kFormulaQueuedNote), findsOneWidget);
    expect(
        tester
            .widget<DropdownButton<E1rmFormula>>(
                find.byType(DropdownButton<E1rmFormula>))
            .value,
        E1rmFormula.epley);
    await tap(tester, 'Cancel');

    // The app restarts, and then the device reconnects.
    prefs = server.install(log);
    await prefs.resume();
    await tester.pump();
    expect(prefs.isQueued(_uid, _bench), isTrue);
    server._results.add((data: server.local, confirmed: false));
    await tester.pump();
    expect(prefs.forExercise(_uid, _bench), E1rmFormula.epley);
    expect(prefs.isQueued(_uid, _bench), isTrue, reason: 'still not sent');
    server._results.add((data: server.local, confirmed: true));
    await tester.pump();
    expect(prefs.isQueued(_uid, _bench), isFalse);
    expect(prefs.takeRefusal(), isNull);
    expect(prefs.forExercise(_uid, _bench), E1rmFormula.epley);
    expect(log.json, isNull);
  });

  testWidgets('online, it saves without saying it is waiting',
      (WidgetTester tester) async {
    final _PlanService service = _PlanService(await _seed());
    final _Server server = _Server();
    final ExerciseFormulaPreferences prefs = server.install(_Log());
    await open(tester, service);
    await choose(tester, E1rmFormula.wathen);
    expect(find.text(kFormulaQueuedNote), findsNothing);
    await tap(tester, 'Save');
    expect(result, true);
    expect(service.saves, 0);
    expect(prefs.forExercise(_uid, _bench), E1rmFormula.wathen);
    expect(find.textContaining('saved on this device'), findsNothing);
  });

  testWidgets('Cancel changes nothing', (WidgetTester tester) async {
    final FakeFirebaseFirestore db = await _seed();
    final Map<String, dynamic>? before = await _blockOf(db);
    final _PlanService service = _PlanService(db);
    final _Server server = _Server();
    final ExerciseFormulaPreferences prefs = server.install(_Log());
    await open(tester, service);
    await choose(tester, E1rmFormula.brzycki);
    await setPrimaryIncrement(tester, '5');
    await tap(tester, 'Cancel');
    expect(result, isNull);
    expect(server.writes, 0);
    expect(service.saves, 0);
    expect(await _blockOf(db), before);
    expect(prefs.forExercise(_uid, _bench), E1rmFormula.goodlift);
  });

  testWidgets('if the block cannot be saved, the formula is left alone too',
      (WidgetTester tester) async {
    final FakeFirebaseFirestore db = await _seed();
    final Map<String, dynamic>? before = await _blockOf(db);
    final _PlanService service = _PlanService(db)..offline = true;
    final _Server server = _Server();
    final ExerciseFormulaPreferences prefs = server.install(_Log());

    await open(tester, service);
    await choose(tester, E1rmFormula.brzycki);
    await setPrimaryIncrement(tester, '5');
    await tap(tester, 'Save');
    expect(result, 'open', reason: 'nothing is lost: it can be retried');
    expect(find.textContaining('the E1RM formula was not changed either'),
        findsOneWidget);
    expect(server.writes, 0);
    expect(prefs.forExercise(_uid, _bench), E1rmFormula.goodlift);
    expect(await _blockOf(db), before);

    // Cancel still means nothing changed.
    await tap(tester, 'Cancel');
    expect(result, isNull);
    expect(server.writes, 0);

    // Or reconnect, and Save does both.
    await open(tester, service);
    await choose(tester, E1rmFormula.brzycki);
    await setPrimaryIncrement(tester, '5');
    await tap(tester, 'Save');
    service.offline = false;
    await tap(tester, 'Save');
    expect(result, true);
    expect(prefs.forExercise(_uid, _bench), E1rmFormula.brzycki);
    final Map<String, dynamic> settings =
        ((await _blockOf(db))!['exerciseSettings'] as Map)[_bench]
            as Map<String, dynamic>;
    expect((settings['increments'] as Map)['primary'], 5.0);
  });

  testWidgets(
      'if only the formula is refused, it says the rest is saved, and a retry '
      'writes only the formula', (WidgetTester tester) async {
    final FakeFirebaseFirestore db = await _seed();
    final _PlanService service = _PlanService(db);
    final _Server server = _Server()
      ..onWrite = () async => throw FirebaseException(
          plugin: 'cloud_firestore', code: 'permission-denied');
    final ExerciseFormulaPreferences prefs = server.install(_Log());

    await open(tester, service);
    await choose(tester, E1rmFormula.epley);
    await setPrimaryIncrement(tester, '5');
    await tap(tester, 'Save');
    expect(result, 'open');
    expect(service.saves, 1);
    expect(
        find.text('Your other changes are saved. The E1RM formula was not '
            'saved. You may no longer have access to change it.'),
        findsOneWidget);
    expect(prefs.forExercise(_uid, _bench), E1rmFormula.goodlift,
        reason: 'the old choice is back');
    expect(prefs.takeRefusal(), isNull, reason: 'it has already been said');

    server.onWrite = () async {};
    await tap(tester, 'Save');
    expect(result, true);
    expect(service.saves, 1, reason: 'the block is not written twice');
    expect(prefs.forExercise(_uid, _bench), E1rmFormula.epley);
  });

  testWidgets('however it closes after a partial save, the hints are reloaded',
      (WidgetTester tester) async {
    for (final String how in <String>['Cancel', 'outside', 'back']) {
      final _PlanService service = _PlanService(await _seed());
      final _Server server = _Server()
        ..onWrite = () async => throw StateError('refused');
      final ExerciseFormulaPreferences prefs = server.install(_Log());
      await open(tester, service);
      await choose(tester, E1rmFormula.epley);
      await setPrimaryIncrement(tester, '5');
      await tap(tester, 'Save');
      expect(find.textContaining('Please try again.'), findsOneWidget);
      if (how == 'Cancel') {
        await tap(tester, 'Cancel');
      } else if (how == 'outside') {
        await tester.tapAt(const Offset(1, 1));
        await tester.pumpAndSettle();
      } else {
        await tester.binding.handlePopRoute();
        await tester.pumpAndSettle();
      }
      expect(result, true, reason: how);
      expect(prefs.forExercise(_uid, _bench), E1rmFormula.goodlift);
    }
  });

  testWidgets('changing more after a partial save saves that as well',
      (WidgetTester tester) async {
    final FakeFirebaseFirestore db = await _seed();
    final _PlanService service = _PlanService(db);
    final _Server server = _Server()
      ..onWrite = () async => throw StateError('refused');
    server.install(_Log());
    await open(tester, service);
    await choose(tester, E1rmFormula.epley);
    await setPrimaryIncrement(tester, '5');
    await tap(tester, 'Save');
    await setPrimaryIncrement(tester, '10');
    server.onWrite = () async {};
    await tap(tester, 'Save');
    expect(result, true);
    expect(service.saves, 2);
    final Map<String, dynamic> settings =
        ((await _blockOf(db))!['exerciseSettings'] as Map)[_bench]
            as Map<String, dynamic>;
    expect((settings['increments'] as Map)['primary'], 10.0);
  });

  testWidgets('without a formula change, Save works as before',
      (WidgetTester tester) async {
    final FakeFirebaseFirestore db = await _seed();
    final _PlanService service = _PlanService(db)..offline = true;
    final _Server server = _Server();
    server.install(_Log());
    await open(tester, service);
    await tap(tester, 'Save');
    expect(service.saves, 1, reason: 'it still saves any repair');
    expect(
        find.text('Could not save — check your connection and try again.'),
        findsOneWidget);
    service.offline = false;
    await tap(tester, 'Save');
    expect(result, true);
    expect(server.writes, 0);
  });
}
