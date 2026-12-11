import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:fake_cloud_firestore/fake_cloud_firestore.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/leaderboard/leaderboard_controller.dart';
import 'package:localtest222/leaderboard/leaderboard_models.dart';
import 'package:localtest222/leaderboard/leaderboard_repository.dart';
import 'package:localtest222/leaderboard/leaderboard_view.dart';
import 'package:localtest222/main.dart' show routeObserver;
import 'package:localtest222/profile/core/historical_performance.dart';
import 'package:localtest222/profile/core/monthly_performance.dart';
import 'package:localtest222/profile/core/nz_calendar.dart';
import 'package:localtest222/profile/ui/historical_showcase.dart';
import 'package:localtest222/profile/ui/monthly_showcase.dart';
import 'package:localtest222/profile/ui/performance_section.dart';
import 'package:localtest222/profile/ui/units.dart';
import 'package:localtest222/social/buddy_repository.dart';

final now = DateTime.utc(2026, 12, 1, 0);
const november = '2026-11';
const october = '2026-10';
const december = '2026-12';

Map<String, dynamic> _fixture() => jsonDecode(
      File('functions/test/fixtures/profile_monthly_sample.json')
          .readAsStringSync(),
    ) as Map<String, dynamic>;

Map<String, dynamic> _row(String uid, String month, int units) => {
      'uid': uid,
      'periodKey': month,
      'username': uid,
      'totalPointsUnits': units,
      'tieBreakDateKey': '$month-07',
    };

Future<void> _seed(
  FakeFirebaseFirestore db,
  String month,
  Map<String, dynamic> row, {
  Map<String, dynamic> board = const {},
}) async {
  final ref = db.collection('leaderboards').doc(month);
  await ref.set({'kind': 'month', 'periodKey': month, ...board});
  await ref.collection('entries').doc(row['uid'] as String).set(row);
}

MonthlyView _detail(String month, [Map<String, dynamic>? fixture]) =>
    MonthlyView.resolvePeriod(
      MonthlySource.answered(
        MonthlySnapshot.fromMap(fixture?['snapshot']),
        isFromCache: false,
      ),
      period: month,
      mayUseCache: true,
    );

Finder _key(String label) => find.byKey(ValueKey<String>(label));

class _SlowRepository extends LeaderboardRepository {
  _SlowRepository()
      : super(firestore: FakeFirebaseFirestore(), clock: () => now);

  final pending = <String, Completer<LeaderboardPageResult>>{};

  @override
  Future<String?> fetchOldestHistoricalMonth() async => october;

  @override
  Future<LeaderboardPageResult> fetchHistoricalPage(
    String month, {
    required LeaderboardSexFilter sex,
    bool ageAdjusted = false,
  }) =>
      pending.putIfAbsent(month, Completer<LeaderboardPageResult>.new).future;
}

LeaderboardPageResult _page(String uid) => LeaderboardPageResult(
      entries: [
        LeaderboardEntry(uid: uid, rank: 1, totalPointsUnits: 12345),
      ],
      hasMore: false,
    );

void main() {
  test('last completed month follows Auckland across years and winter', () {
    expect(
        latestCompletedNzMonth(DateTime.utc(2026, 12, 31, 10, 59)), november);
    expect(latestCompletedNzMonth(DateTime.utc(2026, 12, 31, 11)), december);
    expect(
        latestCompletedNzMonth(DateTime.utc(2027, 5, 31, 11, 59)), '2027-04');
    expect(latestCompletedNzMonth(DateTime.utc(2027, 5, 31, 12)), '2027-05');
    expect(shiftMonthKey('2027-01', -1), december);
  });

  test('historical boards use recorded rankings and bound the calendar',
      () async {
    final db = FakeFirebaseFirestore();
    await _seed(db, october, _row('october', october, 10000));
    await _seed(db, november, _row('november', november, 30000));
    await _seed(db, november, _row('runner-up', november, 20000));
    await _seed(db, december, _row('current', december, 90000));
    final repo = LeaderboardRepository(firestore: db, clock: () => now);
    final controller = LeaderboardController(repository: repo);
    addTearDown(controller.dispose);

    await controller.selectPeriod(LeaderboardPeriod.previousMonths);
    await controller.loadHistoryBounds();
    expect(controller.periodKey, november);
    expect(controller.entries.map((row) => row.uid), ['november', 'runner-up']);
    expect(controller.canGoForward, isFalse);
    expect(controller.canGoBack, isTrue);
    await controller.stepMonth(-1);
    expect(controller.periodKey, october);
    expect(controller.canGoBack, isFalse);
    await controller.stepMonth(-1);
    expect(controller.entries.single.uid, 'october');
    await controller.stepMonth(1);
    expect(controller.entries.first.uid, 'november');
  });

  test('late responses never replace the selected month', () async {
    final repo = _SlowRepository();
    final controller = LeaderboardController(repository: repo);
    addTearDown(controller.dispose);
    final original = controller.selectPeriod(LeaderboardPeriod.previousMonths);
    await controller.loadHistoryBounds();
    final previous = controller.stepMonth(-1);
    repo.pending[october]!.complete(_page('older'));
    await previous;
    repo.pending[november]!.complete(_page('newer'));
    await original;
    expect(controller.periodKey, october);
    expect(controller.entries.single.uid, 'older');
    await controller.stepMonth(1);
    expect(controller.entries.single.uid, 'newer');
  });

  test('marked future architecture board requires a recorded final result',
      () async {
    final db = FakeFirebaseFirestore();
    final repo = LeaderboardRepository(
      firestore: db,
      clock: () => DateTime.utc(2027, 1, 2),
    );
    final row = _row('athlete', december, 5500000);
    await _seed(db, december, row, board: {'entryGeneration': 1});
    await expectLater(
      repo.fetchHistoricalPage(december, sex: LeaderboardSexFilter.all),
      throwsA(isA<HistoricalMonthPending>()),
    );
    await _seed(db, december, row, board: {
      'entryGeneration': 1,
      'final': {'generation': 1, 'recordsDigest': 'recorded'},
    });
    final page =
        await repo.fetchHistoricalPage(december, sex: LeaderboardSexFilter.all);
    final entry = await repo.fetchHistoricalEntry(december, 'athlete');
    expect(page.entries.single.totalPointsUnits, entry!['totalPointsUnits']);
  });

  test('only available published sex filters can be used', () async {
    final db = FakeFirebaseFirestore();
    final repo = LeaderboardRepository(firestore: db, clock: () => now);
    await _seed(db, november, _row('raw', november, 4500000));
    final filtered = db.collection('leaderboards').doc('${november}_female');
    final data = {
      'sexBoardSchemaVersion': 1,
      'sexFilter': 'female',
      'periodKey': november,
      'view': 'raw',
      'entries': [_row('filtered', november, 12345)],
    };
    await filtered.set({...data, 'generatedAt': now.toIso8601String()});
    final page = await repo.fetchHistoricalPage(november,
        sex: LeaderboardSexFilter.female);
    expect(page.entries.single.uid, 'filtered');
    await filtered.set({
      ...data,
      'generatedAt': now.subtract(const Duration(days: 1)).toIso8601String()
    });
    await expectLater(
      repo.fetchHistoricalPage(november, sex: LeaderboardSexFilter.female),
      throwsA(isA<HistoricalFilterUnavailable>()),
    );
  });

  test('missing, explicit zero, partial and detailed records stay distinct',
      () {
    expect(HistoricalPerformance.fromMap(november, 'me', null), isNull);
    expect(HistoricalPerformance.fromMap(november, 'me', {}), isNull);
    final zero =
        HistoricalPerformance.fromMap(november, 'me', _row('me', november, 0))!;
    expect(zero.totalUnits, 0);
    expect(zero.categoryTotals, isEmpty);
    final fixture = _fixture();
    final payload = fixture['leaderboard'] as Map<String, dynamic>;
    final snapshot = fixture['snapshot'] as Map<String, dynamic>;
    final partial = HistoricalPerformance.fromMap(november, 'me', payload)!;
    expect(partial.categoryTotals, isNotEmpty);
    expect(partial.contributions, isNotEmpty);
    expect(partial.agreesWith(_detail(november, fixture)), isTrue);
    final different = HistoricalPerformance.fromMap(november, 'me', {
      ...payload,
      'formulaVersion': 'another-approved-curve',
    })!;
    expect(different.agreesWith(_detail(november, fixture)), isFalse);
    final same = HistoricalPerformance.fromMap(november, 'me', {
      ...payload,
      'formulaVersion': snapshot['formulaVersion'],
    })!;
    expect(same.agreesWith(_detail(november, fixture)), isTrue);
  });

  testWidgets('historical standings open the same month and preserve filters',
      (tester) async {
    tester.view.physicalSize = const Size(303, 900);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final db = FakeFirebaseFirestore();
    await db.collection('socialGraph').doc('me').set({
      'friends': ['friend']
    });
    await _seed(db, november, _row('friend', november, 1234500));
    await _seed(db, november, _row('stranger', november, 1000000));
    await db.collection('leaderboards').doc('${november}_female').set({
      'sexBoardSchemaVersion': 1,
      'sexFilter': 'female',
      'periodKey': november,
      'view': 'raw',
      'generatedAt': now.toIso8601String(),
      'entries': [
        _row('friend', november, 1234500),
        _row('stranger', november, 1000000)
      ],
    });
    final repo = LeaderboardRepository(firestore: db, clock: () => now);
    final controller = LeaderboardController(repository: repo);
    addTearDown(controller.dispose);

    await tester.pumpWidget(MaterialApp(
      navigatorObservers: [routeObserver],
      builder: (context, child) => MediaQuery(
        data: MediaQuery.of(context)
            .copyWith(textScaler: const TextScaler.linear(1.25)),
        child: child!,
      ),
      home: Scaffold(
          body: Builder(
              builder: (context) => SingleChildScrollView(
                    padding: const EdgeInsets.symmetric(horizontal: 12),
                    child: LeaderboardView(
                      controller: controller,
                      buddies:
                          BuddyRepository(firestore: db, overrideUid: 'me'),
                      onOpenProfile: (_) =>
                          fail('Historical row used the lifetime route'),
                      onOpenHistoricalProfile: (uid, month) =>
                          Navigator.of(context).push(
                        MaterialPageRoute<void>(
                            builder: (_) => Scaffold(
                                  appBar: AppBar(),
                                  body: PerformanceSection(
                                    initialTab: PerformanceTab.previousMonths,
                                    lifetime: const Text('Lifetime'),
                                    monthly: const Text('Current'),
                                    previousMonths: HistoricalShowcase(
                                      uid: uid,
                                      mayRead: true,
                                      initialMonth: month,
                                      repository: repo,
                                      detailsFor: _detail,
                                      unitsFor: (_) => WeightUnits.kilograms,
                                    ),
                                  ),
                                )),
                      ),
                    ),
                  ))),
    ));
    await tester.pumpAndSettle();
    await tester.tap(_key('leaderboard-period-previousMonths'));
    await tester.pumpAndSettle();
    await controller.setSexFilter(LeaderboardSexFilter.female);
    await tester.pumpAndSettle();
    expect(
      tester.widget<LeaderboardRow>(_key('leaderboard-row-stranger')).onTap,
      isNull,
    );
    await tester.tap(_key('leaderboard-row-friend'));
    await tester.pumpAndSettle();
    expect(find.text('November 2026'), findsOneWidget);
    expect(find.text('123.45'), findsOneWidget);
    expect(find.text('Lifetime'), findsNothing);
    await tester.pageBack();
    await tester.pumpAndSettle();
    expect(controller.periodKey, november);
    expect(controller.sexFilter, LeaderboardSexFilter.female);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets(
      'historical profile shows recorded details and clears them on revocation',
      (tester) async {
    final db = FakeFirebaseFirestore();
    final fixture = _fixture();
    await _seed(db, november, {
      ..._row('me', november, 6584321),
      ...fixture['leaderboard'] as Map<String, dynamic>,
    });
    await _seed(db, october, _row('another', october, 5));
    final repo = LeaderboardRepository(firestore: db, clock: () => now);
    Widget profile(bool allowed) => MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(
              child: HistoricalShowcase(
                uid: 'me',
                mayRead: allowed,
                repository: repo,
                detailsFor: (month) => allowed
                    ? _detail(month, fixture)
                    : MonthlyView.resolvePeriod(
                        const MonthlySource.denied(),
                        period: month,
                        mayUseCache: false,
                      ),
                unitsFor: (_) => WeightUnits.kilograms,
              ),
            ),
          ),
        );
    await tester.pumpWidget(profile(true));
    await tester.pumpAndSettle();
    expect(find.byType(MonthlyCategoryCard), findsNWidgets(5));
    expect(find.text('658.43'), findsWidgets);
    await tester.tap(find.byTooltip('Previous month'));
    await tester.pumpAndSettle();
    expect(find.text('October 2026'), findsOneWidget);
    expect(
        find.text('No recorded monthly scores are available.'), findsOneWidget);
    expect(find.text('0.00'), findsNothing);
    await tester.tap(find.byTooltip('Next month'));
    await tester.pumpAndSettle();
    await tester.pumpWidget(profile(false));
    await tester.pumpAndSettle();
    expect(find.byType(MonthlyCategoryCard), findsNothing);
    expect(find.text('658.43'), findsNothing);
    expect(find.text('Monthly scores are private.'), findsOneWidget);
  });
}
