// The profile's THIS MONTH section on the client: the New Zealand month,
// parsing (and refusing) the server's snapshot, what each read state may show,
// and who is shown a copy already saved on the device.
//
// functions/test/fixtures/profile_monthly_sample.json is genuine server output
// (functions/test/leaderboard_monthly_profile.test.js asserts it), stored with
// the leaderboard entry it must equal.

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:fake_cloud_firestore/fake_cloud_firestore.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/profile/core/monthly_performance.dart';
import 'package:localtest222/profile/core/nz_calendar.dart';
import 'package:localtest222/profile/core/re_catalog.dart';
import 'package:localtest222/profile/data/identity_repository.dart';
import 'package:localtest222/profile/data/media_outbox.dart';
import 'package:localtest222/profile/data/media_repository.dart';
import 'package:localtest222/profile/data/media_staging.dart';
import 'package:localtest222/profile/data/media_uploader.dart';
import 'package:localtest222/profile/data/profile_repository.dart';
import 'package:localtest222/profile/data/showcase_repository.dart';
import 'package:localtest222/profile/data/story_repository.dart';
import 'package:localtest222/profile/profile_controller.dart';

const String kDbBench = 'kTs5fLSTKjUkUZL10iii';

String _fixture(String name) =>
    File('functions/test/fixtures/$name').readAsStringSync();

final Map<String, dynamic> _sample =
    jsonDecode(_fixture('profile_monthly_sample.json')) as Map<String, dynamic>;

/// A fresh, mutable copy of the server's snapshot.
Map<String, dynamic> _raw() =>
    jsonDecode(jsonEncode(_sample['snapshot'])) as Map<String, dynamic>;

Map<String, dynamic> _month(Map<String, dynamic> raw, [String p = '2026-11']) =>
    (raw['months'] as Map<String, dynamic>)[p] as Map<String, dynamic>;

Map<String, dynamic> _category(Map<String, dynamic> raw, String key) =>
    (_month(raw)['categories'] as Map<String, dynamic>)[key]
        as Map<String, dynamic>;

List<dynamic> _history(Map<String, dynamic> raw, String key) =>
    _category(raw, key)['history'] as List<dynamic>;

final DateTime _november = DateTime.utc(2026, 11, 28);
final DateTime _december = DateTime.utc(2026, 12, 5);

MonthlySource _answered(Object? raw, {bool fromCache = false}) =>
    MonthlySource.answered(MonthlySnapshot.fromMap(raw),
        isFromCache: fromCache);

MonthlyView _resolve(
  MonthlySource source, {
  DateTime? now,
  bool mayUseCache = true,
  bool listenerFailed = false,
}) =>
    MonthlyView.resolve(source,
        now: now ?? _november,
        mayUseCache: mayUseCache,
        listenerFailed: listenerFailed);

/// Every `watchMonthly` is a new listener, driven by hand.
class _ScriptedProfiles extends ProfileRepository {
  _ScriptedProfiles({required super.firestore});

  final List<StreamController<MonthlySource>> listeners =
      <StreamController<MonthlySource>>[];

  @override
  Stream<MonthlySource> watchMonthly(String uid) {
    final StreamController<MonthlySource> c =
        StreamController<MonthlySource>();
    listeners.add(c);
    return c.stream;
  }

  void emit(MonthlySource monthly) => listeners.last.add(monthly);
}

void main() {
  group('the New Zealand month', () {
    test('matches the server calendar, daylight saving included', () {
      final List<dynamic> vectors =
          jsonDecode(_fixture('nz_period_vectors.json')) as List<dynamic>;
      expect(vectors.length, greaterThan(400));
      for (final dynamic v in vectors) {
        final List<dynamic> pair = v as List<dynamic>;
        expect(nzPeriodKey(DateTime.parse(pair[0] as String)), pair[1],
            reason: '${pair[0]}');
      }
    });

    test('is the same whatever zone the device is in', () {
      final DateTime utc = DateTime.utc(2026, 11, 30, 11);
      expect(nzPeriodKey(utc), '2026-12', reason: 'already the 1st there');
      expect(nzPeriodKey(utc.toLocal()), '2026-12');
    });

    test('the next month starts exactly when the key changes', () {
      for (int m = 0; m < 120; m++) {
        final DateTime now = DateTime.utc(2025, 1 + m, 15);
        final DateTime start = nextNzMonthStart(now);
        expect(start.isAfter(now), isTrue);
        expect(
            nzPeriodKey(start.subtract(const Duration(milliseconds: 1))),
            nzPeriodKey(now));
        expect(nzPeriodKey(start), isNot(nzPeriodKey(now)));
      }
    });
  });

  group('parsing server output', () {
    final MonthlyPerformance month =
        MonthlySnapshot.fromMap(_raw())!.month('2026-11')!;
    final Map<String, dynamic> board =
        _sample['leaderboard'] as Map<String, dynamic>;

    test('totals equal the monthly leaderboard, in integer units', () {
      expect(month.totalUnits, board['totalPointsUnits']);
      expect(month.categories.keys,
          kReCategories.map((ReCategory c) => c.key));
      final Map<String, dynamic> totals =
          board['categoryTotalsUnits'] as Map<String, dynamic>;
      for (final ReCategory c in kReCategories) {
        expect(month.categories[c.key]!.totalUnits, totals[c.key],
            reason: c.key);
      }
    });

    test('each exercise\'s share equals the leaderboard breakdown', () {
      final Map<String, dynamic> breakdown =
          board['categoryExerciseBreakdown'] as Map<String, dynamic>;
      for (final ReCategory c in kReCategories) {
        final Map<Object?, List<Object?>> rows = <Object?, List<Object?>>{
          for (final dynamic r in breakdown[c.key] as List<dynamic>)
            (r as Map<String, dynamic>)['exerciseId']: <Object?>[
              r['pointsUnits'],
              r['sessionCount'],
            ],
        };
        for (final ReExercise e in reExercisesOfCategory(c.key)) {
          final MonthlyScores share =
              month.categories[c.key]!.forExercise(e.exerciseId);
          expect(<int>[share.totalUnits, share.history.length],
              rows[e.exerciseId] ?? <int>[0, 0],
              reason: e.displayName);
        }
      }
    });

    test('the highest score agrees with the server\'s', () {
      for (final ReCategory c in kReCategories) {
        final Map<String, dynamic>? best =
            _category(_raw(), c.key)['best'] as Map<String, dynamic>?;
        final MonthlyScore? ours = month.categories[c.key]!.best;
        expect(<Object?>[ours?.dateKey, ours?.exerciseId, ours?.pointsUnits],
            <Object?>[best?['dateKey'], best?['exerciseId'], best?['pointsUnits']],
            reason: c.key);
      }
    });

    test('a row is the winning set, at its own date\'s bodyweight', () {
      final List<MonthlyScore> press =
          month.categories[ReCategoryKey.horizontalPress]!.history;
      expect(press.map((MonthlyScore s) => s.dateKey),
          <String>['2026-11-27', '2026-11-10', '2026-11-03']);
      expect(press.map((MonthlyScore s) => s.bodyweightKg),
          <double>[90, 85, 85]);
      // The same 120 kg × 6: fewer points for the heavier athlete.
      expect(press.first.e1rmKg, press.last.e1rmKg);
      expect(press.first.pointsUnits, lessThan(press.last.pointsUnits));
      // 60 kg dumbbells beat a 100 kg bench that day, on points.
      expect(press[1].exerciseId, kDbBench);
      expect(press[1].e1rmKg, 60);
    });

    test('an equal best score belongs to the earlier date', () {
      MonthlyScore at(String date) => MonthlyScore(
            record: month.categories[ReCategoryKey.horizontalPress]!.history
                .firstWhere((MonthlyScore s) => s.dateKey == date)
                .record,
            displayName: 'x',
            pointsUnits: 5,
          );
      final MonthlyScores tie =
          MonthlyScores(<MonthlyScore>[at('2026-11-27'), at('2026-11-03')]);
      expect(tie.best!.dateKey, '2026-11-03');
    });

    test('an unknown exercise still counts, under the server\'s name', () {
      final Map<String, dynamic> raw = _raw();
      final Map<String, dynamic> row =
          _history(raw, 'squatPattern').isEmpty
              ? _history(raw, 'hipHinge').first as Map<String, dynamic>
              : _history(raw, 'squatPattern').first as Map<String, dynamic>;
      row['exerciseId'] = 'addedAfterThisBuild';
      row['slot'] = 'newLift';
      row['displayName'] = 'A Newer Lift';
      final MonthlyPerformance parsed =
          MonthlySnapshot.fromMap(raw)!.month('2026-11')!;
      expect(parsed.totalUnits, month.totalUnits);
      expect(
          parsed.categories.values
              .expand((MonthlyScores s) => s.history)
              .map((MonthlyScore s) => s.displayName),
          contains('A Newer Lift'));
    });

    test('missing details stay unknown, never zero', () {
      final Map<String, dynamic> raw = _raw();
      _month(raw)['status'] = 'partial';
      (_history(raw, 'horizontalPress').first as Map<String, dynamic>)
        ..remove('e1rm')
        ..remove('bodyweightKg');
      final MonthlyPerformance parsed =
          MonthlySnapshot.fromMap(raw)!.month('2026-11')!;
      final MonthlyScore s = parsed.categories['horizontalPress']!.history.first;
      expect(parsed.isPartial, isTrue);
      expect(<Object?>[s.e1rmKg, s.bodyweightKg], <Object?>[null, null]);
      expect(parsed.totalUnits, month.totalUnits);
    });

    test('another schema or version is not read at all', () {
      for (final Object? bad in <Object?>[
        null,
        'x',
        <String, Object?>{},
        _raw()..['schema'] = 'profileShowcaseV2',
        _raw()..['version'] = 2,
        _raw()..['months'] = 'x',
      ]) {
        expect(MonthlySnapshot.fromMap(bad), isNull);
      }
    });

    final Map<String, void Function(Map<String, dynamic>)> corruptions =
        <String, void Function(Map<String, dynamic>)>{
      'a month total that is not the sum': (Map<String, dynamic> r) =>
          _month(r)['totalPointsUnits'] += 1,
      'a category total that is not the sum': (Map<String, dynamic> r) =>
          _category(r, 'hipHinge')['totalPointsUnits'] += 1,
      'a missing category': (Map<String, dynamic> r) =>
          (_month(r)['categories'] as Map<String, dynamic>).remove('hipHinge'),
      'a missing row': (Map<String, dynamic> r) =>
          _history(r, 'hipHinge').removeLast(),
      'two rows on one date': (Map<String, dynamic> r) {
        final List<dynamic> h = _history(r, 'horizontalPress');
        (h[0] as Map<String, dynamic>)['dateKey'] =
            (h[1] as Map<String, dynamic>)['dateKey'];
      },
      'a row from another month': (Map<String, dynamic> r) =>
          (_history(r, 'hipHinge').first as Map<String, dynamic>)['dateKey'] =
              '2026-10-30',
      'a row without its load': (Map<String, dynamic> r) =>
          (_history(r, 'hipHinge').first as Map<String, dynamic>)
              .remove('weight'),
      'points that are not integer units': (Map<String, dynamic> r) =>
          (_history(r, 'hipHinge').first
              as Map<String, dynamic>)['pointsUnits'] = 1.5,
      'an unknown status': (Map<String, dynamic> r) =>
          _month(r)['status'] = 'building',
      'another month\'s data': (Map<String, dynamic> r) =>
          _month(r)['periodKey'] = '2026-10',
    };
    corruptions.forEach((String what, void Function(Map<String, dynamic>) f) {
      test('$what hides the month instead of showing wrong numbers', () {
        final Map<String, dynamic> raw = _raw();
        f(raw);
        final MonthlyView view = _resolve(_answered(raw));
        expect(view.status, MonthlyStatus.notReady);
        expect(view.month, isNull);
      });
    });
  });

  group('what each state shows', () {
    test('scores for the current month', () {
      final MonthlyView v = _resolve(_answered(_raw()));
      expect(v.status, MonthlyStatus.ready);
      expect(v.periodKey, '2026-11');
      expect(v.isSavedCopy, isFalse);
    });

    test('on the 1st the new month shows, confirmed empty, before any workout',
        () {
      final MonthlySource source = _answered(_raw());
      final DateTime midnight = DateTime.utc(2026, 11, 30, 11); // NZDT
      expect(
          _resolve(source,
                  now: midnight.subtract(const Duration(seconds: 1)))
              .status,
          MonthlyStatus.ready);
      final MonthlyView v = _resolve(source, now: midnight);
      expect(v.periodKey, '2026-12');
      expect(v.status, MonthlyStatus.empty);
      expect(v.month!.totalUnits, 0);
    });

    test('a snapshot that stops before this month is stale, never zero', () {
      final MonthlyView v =
          _resolve(_answered(_raw()), now: DateTime.utc(2027, 1, 10));
      expect(v.status, MonthlyStatus.stale);
      expect(v.periodKey, '2027-01');
      expect(v.month, isNull);
    });

    test('no snapshot is "not ready", never zero', () {
      expect(_resolve(_answered(null)).status, MonthlyStatus.notReady);
      expect(_resolve(_answered(null)).month, isNull);
    });

    test('loading, denied and failed are all different, and show nothing', () {
      expect(_resolve(const MonthlySource.pending()).status,
          MonthlyStatus.loading);
      expect(
          _resolve(const MonthlySource.pending(), listenerFailed: true).status,
          MonthlyStatus.failed);
      expect(_resolve(const MonthlySource.denied()).status,
          MonthlyStatus.denied);
      expect(
          _resolve(const MonthlySource.denied(), listenerFailed: true).status,
          MonthlyStatus.denied);
    });

    test('offline: saved scores are shown as a saved copy', () {
      final MonthlyView v = _resolve(_answered(_raw(), fromCache: true));
      expect(v.status, MonthlyStatus.ready);
      expect(v.isSavedCopy, isTrue);
    });

    test('offline: an empty, missing or old saved copy never claims zero', () {
      for (final MonthlyView v in <MonthlyView>[
        _resolve(_answered(_raw(), fromCache: true), now: _december),
        _resolve(_answered(null, fromCache: true)),
        _resolve(_answered(_raw(), fromCache: true),
            now: DateTime.utc(2027, 3, 3)),
      ]) {
        expect(v.status, MonthlyStatus.waiting);
        expect(v.month, isNull);
      }
    });

    test('unknown access: nothing from the cache until the server answers', () {
      final MonthlyView cached =
          _resolve(_answered(_raw(), fromCache: true), mayUseCache: false);
      expect(cached.status, MonthlyStatus.waiting);
      expect(cached.month, isNull);
      expect(_resolve(_answered(_raw()), mayUseCache: false).status,
          MonthlyStatus.ready);
      expect(
          _resolve(_answered(_raw()), mayUseCache: false, listenerFailed: true)
              .month,
          isNull);
    });

    test('a listener that fails later keeps scores, as a possibly old copy',
        () {
      final MonthlyView v = _resolve(_answered(_raw()), listenerFailed: true);
      expect(v.status, MonthlyStatus.ready);
      expect(v.isSavedCopy, isTrue);
      expect(
          _resolve(_answered(_raw()), now: _december, listenerFailed: true)
              .status,
          MonthlyStatus.failed);
    });
  });

  group('where it is read from', () {
    late FakeFirebaseFirestore db;
    setUp(() => db = FakeFirebaseFirestore());

    test('its own friend-gated document', () async {
      await db.doc('users_showcase_monthly/athlete').set(_raw());
      final MonthlySource source =
          await ProfileRepository(firestore: db).watchMonthly('athlete').first;
      expect(_resolve(source).month!.totalUnits,
          (_sample['leaderboard'] as Map<String, dynamic>)['totalPointsUnits']);
    });

    test('NEVER users_public: a month forged there is ignored', () async {
      await db.doc('users_public/athlete').set(<String, Object?>{
        'username': 'A',
        ..._raw(),
        kProfileMonthlySchema: _raw(),
      });
      final MonthlySource source =
          await ProfileRepository(firestore: db).watchMonthly('athlete').first;
      expect(source.snapshot, isNull);
      expect(_resolve(source).status, MonthlyStatus.notReady);
    });

    test('a refusal is an answer; any other failure is an error', () async {
      final StreamController<DocumentSnapshot<Map<String, dynamic>>> raw =
          StreamController<DocumentSnapshot<Map<String, dynamic>>>();
      final List<MonthlySource> seen = <MonthlySource>[];
      final List<Object> errors = <Object>[];
      final StreamSubscription<MonthlySource> sub =
          ProfileRepository.monthlySources(raw.stream)
              .listen(seen.add, onError: errors.add);
      await db.doc('users_showcase_monthly/athlete').set(_raw());
      raw.add(await db.doc('users_showcase_monthly/athlete').get());
      await pumpEventQueue();
      expect(seen.single.snapshot, isNotNull);
      raw.addError(FirebaseException(
          plugin: 'cloud_firestore', code: 'permission-denied'));
      raw.addError(
          FirebaseException(plugin: 'cloud_firestore', code: 'unavailable'));
      await pumpEventQueue();
      expect(seen.last.isDenied, isTrue);
      expect(seen.last.snapshot, isNull, reason: 'nothing is kept');
      expect(errors, hasLength(1));
      await sub.cancel();
      await raw.close();
    });
  });

  group('ProfileController', () {
    late FakeFirebaseFirestore db;
    late MediaOutbox outbox;
    late _ScriptedProfiles profiles;
    late StreamController<List<String>> friends;
    late StreamController<String?> session;
    late DateTime now;

    setUp(() {
      db = FakeFirebaseFirestore();
      outbox = MediaOutbox(MediaOutboxDatabase.memory());
      profiles = _ScriptedProfiles(firestore: db);
      friends = StreamController<List<String>>.broadcast();
      session = StreamController<String?>.broadcast();
      now = _november;
    });

    tearDown(() async {
      // Not awaited: a listener made inside testWidgets lives in its fake-async
      // zone, where the done event these futures wait for never arrives.
      unawaited(friends.close());
      unawaited(session.close());
      await outbox.close();
    });

    ProfileController open({String actor = 'viewer'}) {
      final ShowcaseRepository showcase = ShowcaseRepository(firestore: db);
      final StoryRepository stories =
          StoryRepository(firestore: db, outbox: outbox);
      final ProfileController c = ProfileController(
        targetUid: 'athlete',
        actorUid: actor,
        profiles: profiles,
        identity: IdentityRepository(firestore: db),
        showcase: showcase,
        media: MediaRepository(firestore: db, outbox: outbox),
        stories: stories,
        staging: MediaStaging(outbox: outbox),
        uploader: MediaUploader(
          firestore: db,
          outbox: outbox,
          profiles: profiles,
          showcase: showcase,
          stories: stories,
          ownerUidOverride: () => actor,
        ),
        clock: () => now,
        viewerFriends: () => friends.stream,
        signedInUid: () => session.stream,
      )..start();
      return c;
    }

    final MonthlySource live = _answered(_raw());
    final MonthlySource cached = _answered(_raw(), fromCache: true);

    test('the owner sees their saved copy; a stranger\'s device does not show it',
        () async {
      final ProfileController owner = open(actor: 'athlete');
      profiles.emit(cached);
      await pumpEventQueue();
      expect(owner.monthly.status, MonthlyStatus.ready);

      final ProfileController stranger = open();
      profiles.emit(cached);
      await pumpEventQueue();
      expect(stranger.monthly.status, MonthlyStatus.waiting);
      profiles.emit(const MonthlySource.denied());
      await pumpEventQueue();
      expect(stranger.monthly.status, MonthlyStatus.denied);
      owner.dispose();
      stranger.dispose();
    });

    test('a confirmed friend sees the saved copy; a coach needs the server',
        () async {
      final ProfileController c = open();
      profiles.emit(cached);
      friends.add(<String>['athlete']);
      await pumpEventQueue();
      expect(c.monthly.status, MonthlyStatus.ready);

      final ProfileController coach = open(actor: 'coach');
      profiles.emit(live);
      await pumpEventQueue();
      expect(coach.monthly.status, MonthlyStatus.ready);
      c.dispose();
      coach.dispose();
    });

    test('a friendship ending drops the scores and asks the server again',
        () async {
      final ProfileController c = open();
      friends.add(<String>['athlete']);
      profiles.emit(live);
      await pumpEventQueue();
      expect(c.monthly.month, isNotNull);

      friends.add(const <String>[]);
      await pumpEventQueue();
      expect(c.monthly.month, isNull, reason: 'gone at once, not on refusal');
      expect(c.monthly.status, MonthlyStatus.loading);
      expect(profiles.listeners, hasLength(2), reason: 'a new listener');

      profiles.emit(cached); // the cache still has it
      await pumpEventQueue();
      expect(c.monthly.month, isNull);
      profiles.emit(live); // still allowed, e.g. as their coach
      await pumpEventQueue();
      expect(c.monthly.status, MonthlyStatus.ready);
      c.dispose();
    });

    test('signing out, or into another account, hides them — even offline',
        () async {
      final ProfileController c = open();
      friends.add(<String>['athlete']);
      session.add('viewer');
      profiles.emit(cached);
      await pumpEventQueue();
      expect(c.monthly.month, isNotNull);
      for (final String? uid in <String?>[null, 'someoneElse']) {
        session.add(uid);
        profiles.emit(cached);
        await pumpEventQueue();
        expect(c.monthly.status, MonthlyStatus.denied);
        expect(c.monthly.month, isNull);
      }
      c.dispose();
    });

    test('coming back to the same account asks the server again', () async {
      final ProfileController c = open();
      session.add('viewer');
      profiles.emit(live);
      await pumpEventQueue();
      expect(c.monthly.status, MonthlyStatus.ready);
      session.add(null); // a passing auth event, then the same account
      await pumpEventQueue();
      expect(c.monthly.status, MonthlyStatus.denied);
      session.add('viewer');
      await pumpEventQueue();
      expect(c.monthly.status, MonthlyStatus.loading,
          reason: 'nothing is carried across a session change');
      profiles.emit(live);
      await pumpEventQueue();
      expect(c.monthly.status, MonthlyStatus.ready);
      c.dispose();
    });

    test('a refusal takes the scores away and leaves the profile alone',
        () async {
      await db.doc('users_public/athlete').set(
          <String, Object?>{'username': 'Lifter'});
      final ProfileController c = open();
      profiles.emit(live);
      await pumpEventQueue();
      expect(c.monthly.status, MonthlyStatus.ready);
      profiles.emit(const MonthlySource.denied());
      await pumpEventQueue();
      expect(c.monthly.status, MonthlyStatus.denied);
      expect(c.monthly.month, isNull);
      expect(c.displayName, 'Lifter');
      expect(c.lastError, isNull);
      c.dispose();
    });

    test('becoming friends after a refusal asks again', () async {
      final ProfileController c = open();
      profiles.emit(const MonthlySource.denied());
      await pumpEventQueue();
      friends.add(<String>['athlete']);
      await pumpEventQueue();
      expect(profiles.listeners, hasLength(2));
      profiles.emit(live);
      await pumpEventQueue();
      expect(c.monthly.status, MonthlyStatus.ready);
      c.dispose();
    });

    test('an owner who is refused is told it failed, never that it is private',
        () async {
      final ProfileController c = open(actor: 'athlete');
      profiles.emit(const MonthlySource.denied());
      await pumpEventQueue();
      expect(c.monthly.status, MonthlyStatus.failed);
      expect(c.monthly.month, isNull);
      c.dispose();
    });

    test('a dropped connection keeps the scores; recovery confirms them',
        () async {
      final ProfileController c = open(actor: 'athlete');
      profiles.emit(live);
      await pumpEventQueue();
      profiles.listeners.last.addError(
          FirebaseException(plugin: 'cloud_firestore', code: 'unavailable'));
      await pumpEventQueue();
      expect(<Object>[c.monthly.status, c.monthly.isSavedCopy],
          <Object>[MonthlyStatus.ready, true]);
      c.onResumed();
      profiles.emit(live);
      await pumpEventQueue();
      expect(c.monthly.isSavedCopy, isFalse);
      c.dispose();
    });

    test('the month always follows the clock', () async {
      final ProfileController c = open(actor: 'athlete');
      profiles.emit(live);
      await pumpEventQueue();
      expect(c.monthly.periodKey, '2026-11');
      now = _december;
      expect(c.monthly.periodKey, '2026-12');
      expect(c.monthly.status, MonthlyStatus.empty);
      c.dispose();
    });
  });
}
