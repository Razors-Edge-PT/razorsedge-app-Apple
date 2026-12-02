// The buddy list is ranked by official All Time RE Points (owner decision D6).
//
// It must use the server's leaderboard, never `users_public.rePoints`, which
// older app versions calculated. Anyone who has chosen not to appear on
// leaderboards has no entry there, so no score is shown for them.

import 'dart:async';
import 'dart:io';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:fake_cloud_firestore/fake_cloud_firestore.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/leaderboard/leaderboard_models.dart';
import 'package:localtest222/social/buddy_scores.dart';

// ignore: subtype_of_sealed_class
class _OfflineDb extends Fake implements FirebaseFirestore {
  @override
  CollectionReference<Map<String, dynamic>> collection(String path) =>
      throw FirebaseException(plugin: 'cloud_firestore', code: 'unavailable');
}

/// All Time entries on the server and in this phone's cache, with Firestore's
/// own rules for which one a read uses. The fake has no separate cache.
class _Phone {
  final Map<String, int> server = <String, int>{};
  final Map<String, int> cache = <String, int>{};
  bool online = true;

  /// Runs before each read, with its number. It may change or break anything.
  void Function(int read)? beforeRead;

  /// Reads that wrongly come from the cache, even though the server was asked.
  final Set<int> servedFromCache = <int>{};
  int reads = 0;

  late final FirebaseFirestore db = _PhoneDb(this);

  QuerySnapshot<Map<String, dynamic>> read(
      List<String> ids, GetOptions? options) {
    final int n = ++reads;
    beforeRead?.call(n);
    final Source source = options?.source ?? Source.serverAndCache;
    if (source == Source.server && !online) {
      throw FirebaseException(plugin: 'cloud_firestore', code: 'unavailable');
    }
    final bool fromCache =
        source == Source.cache || !online || servedFromCache.contains(n);
    if (!fromCache) {
      for (final String id in ids) {
        cache.remove(id);
        if (server[id] case final int units) cache[id] = units;
      }
    }
    return _PhoneResult(<String, int>{
      for (final String id in ids)
        if (cache[id] case final int units) id: units,
    }, fromCache);
  }
}

// ignore: subtype_of_sealed_class
class _PhoneDb extends Fake implements FirebaseFirestore {
  _PhoneDb(this.phone);
  final _Phone phone;

  @override
  CollectionReference<Map<String, dynamic>> collection(String path) =>
      _PhoneCollection(phone, '/$path');
}

// ignore: subtype_of_sealed_class
class _PhoneDoc extends Fake
    implements DocumentReference<Map<String, dynamic>> {
  _PhoneDoc(this.phone, this.at);
  final _Phone phone;
  final String at;

  @override
  CollectionReference<Map<String, dynamic>> collection(String path) =>
      _PhoneCollection(phone, '$at/$path');
}

// ignore: subtype_of_sealed_class
class _PhoneCollection extends Fake
    implements CollectionReference<Map<String, dynamic>> {
  _PhoneCollection(this.phone, this.at);
  final _Phone phone;
  final String at;

  @override
  DocumentReference<Map<String, dynamic>> doc([String? path]) =>
      _PhoneDoc(phone, '$at/$path');

  @override
  Query<Map<String, dynamic>> where(
    Object field, {
    Object? isEqualTo,
    Object? isNotEqualTo,
    Object? isLessThan,
    Object? isLessThanOrEqualTo,
    Object? isGreaterThan,
    Object? isGreaterThanOrEqualTo,
    Object? arrayContains,
    Iterable<Object?>? arrayContainsAny,
    Iterable<Object?>? whereIn,
    Iterable<Object?>? whereNotIn,
    bool? isNull,
  }) {
    expect(at, '/leaderboards/$kAllTimePeriodKey/entries');
    expect(field, FieldPath.documentId);
    return _PhoneQuery(phone, whereIn!.cast<String>().toList());
  }
}

// ignore: subtype_of_sealed_class
class _PhoneQuery extends Fake implements Query<Map<String, dynamic>> {
  _PhoneQuery(this.phone, this.ids);
  final _Phone phone;
  final List<String> ids;

  @override
  Future<QuerySnapshot<Map<String, dynamic>>> get([GetOptions? options]) async =>
      phone.read(ids, options);
}

class _PhoneResult extends Fake implements QuerySnapshot<Map<String, dynamic>> {
  _PhoneResult(this.units, this.fromCache);
  final Map<String, int> units;
  final bool fromCache;

  @override
  List<QueryDocumentSnapshot<Map<String, dynamic>>> get docs =>
      <QueryDocumentSnapshot<Map<String, dynamic>>>[
        for (final MapEntry<String, int> e in units.entries)
          _PhoneEntry(e.key, e.value),
      ];

  @override
  SnapshotMetadata get metadata => _PhoneMetadata(fromCache);
}

// ignore: subtype_of_sealed_class
class _PhoneEntry extends Fake
    implements QueryDocumentSnapshot<Map<String, dynamic>> {
  _PhoneEntry(this.id, this.units);
  @override
  final String id;
  final int units;

  @override
  Map<String, dynamic> data() =>
      <String, dynamic>{'uid': id, 'totalPointsUnits': units};
}

class _PhoneMetadata extends Fake implements SnapshotMetadata {
  _PhoneMetadata(this.isFromCache);
  @override
  final bool isFromCache;
}

void main() {
  late FakeFirebaseFirestore db;
  setUp(() => db = FakeFirebaseFirestore());

  Future<void> official(String uid, Object? units, {String? period}) => db
      .collection('leaderboards')
      .doc(period ?? kAllTimePeriodKey)
      .collection('entries')
      .doc(uid)
      .set(<String, dynamic>{'uid': uid, 'totalPointsUnits': units});

  Future<void> person(String uid, String username, num oldPoints) => db
      .collection('users_public')
      .doc(uid)
      .set(<String, dynamic>{'username': username, 'rePoints': oldPoints});

  Future<List<String>> ranked(Map<String, String> people) async {
    final scores =
        await fetchOfficialAllTimeUnits(people.keys.toSet(), firestore: db);
    final uids = people.keys.toList()
      ..sort((a, b) => compareBuddies(
            (units: scores[a] ?? 0, username: people[a]!),
            (units: scores[b] ?? 0, username: people[b]!),
          ));
    return <String>[
      for (final uid in uids)
        '${people[uid]} ${buddyScoreLabel(scores[uid] ?? 0)}',
    ];
  }

  test('official All Time scores decide the order, whatever the old field says',
      () async {
    // An old app version scored these with the old formula, so the old field
    // puts them in the opposite order.
    await person('u1', 'Ana', 9999);
    await person('u2', 'Ben', 10);
    await person('u3', 'Cam', 5000); // hidden from leaderboards
    await person('u4', 'dee', 4000); // no longer trains, and has no points
    await person('u5', 'Eli', 0);
    await official('u1', 50000);
    await official('u2', 123456);
    await official('u5', 50000);
    // This month's board must not be used. Nor must anyone who isn't a buddy.
    await official('u1', 999999, period: '2026-12');
    await official('u3', 888888, period: '2026-12');
    await official('stranger', 999999);

    expect(
      await ranked(<String, String>{
        'u3': 'Cam', 'u1': 'Ana', 'u5': 'Eli', 'u4': 'dee', 'u2': 'Ben',
      }),
      <String>[
        'Ben RE Pts: 1235',
        'Ana RE Pts: 500',
        'Eli RE Pts: 500',
        'Cam RE Pts: —',
        'dee RE Pts: —',
      ],
    );
  });

  test('every buddy is found, however many there are', () async {
    final uids = <String>{for (int i = 0; i < 25; i++) 'uid$i'};
    for (final uid in uids) {
      await official(uid, 100 + int.parse(uid.substring(3)));
    }
    expect(await fetchOfficialAllTimeUnits(uids, firestore: db),
        <String, int>{for (final u in uids) u: 100 + int.parse(u.substring(3))});
    expect(
        await fetchOfficialAllTimeUnits(const <String>{}, firestore: db),
        isEmpty);
  });

  test('an unusable score counts as no score', () async {
    await official('a', 'lots');
    await official('b', 0);
    await official('c', -5);
    await official('d', double.nan);
    await official('e', 100);
    expect(
        await fetchOfficialAllTimeUnits(const <String>{'a', 'b', 'c', 'd', 'e'},
            firestore: db),
        <String, int>{'e': 100});
  });

  test('if scores cannot be read, none are shown', () async {
    expect(
        await fetchOfficialAllTimeUnits(const <String>{'a'},
            firestore: _OfflineDb()),
        isEmpty);
    expect(buddyScoreLabel(0), 'RE Pts: —');
  });

  group('only the server can confirm a score', () {
    test('someone who opts out on another device is never shown from the cache',
        () async {
      final _Phone phone = _Phone()
        ..server.addAll(<String, int>{'amy': 900, 'bea': 500});
      const Set<String> uids = <String>{'amy', 'bea', 'cam'};
      Future<Map<String, int>> open() =>
          fetchOfficialAllTimeUnits(uids, firestore: phone.db);

      expect(await open(), <String, int>{'amy': 900, 'bea': 500});
      expect(phone.cache, <String, int>{'amy': 900, 'bea': 500});

      phone.server.remove('amy'); // opted out elsewhere
      phone.online = false;
      expect(await open(), isEmpty, reason: 'no score, and no partial order');
      expect(phone.cache, contains('amy'), reason: 'it is still cached');

      phone.online = true;
      phone.server['cam'] = 700; // opted in elsewhere
      expect(await open(), <String, int>{'cam': 700, 'bea': 500});
    });

    test('losing the connection part way through shows no scores', () async {
      final _Phone phone = _Phone();
      final Set<String> uids = <String>{for (int i = 0; i < 25; i++) 'uid$i'};
      for (final String uid in uids) {
        phone.server[uid] = 100;
      }
      Future<Map<String, int>> open() =>
          fetchOfficialAllTimeUnits(uids, firestore: phone.db);
      expect(await open(), hasLength(25));
      expect(phone.reads, 3);

      phone
        ..reads = 0
        ..beforeRead = (int read) => phone.online = read < 3;
      expect(await open(), isEmpty);
      expect(phone.reads, 3, reason: 'it failed on the last read');
    });

    test('a later part that comes from the cache is refused', () async {
      final _Phone phone = _Phone();
      final Set<String> uids = <String>{for (int i = 0; i < 25; i++) 'uid$i'};
      for (final String uid in uids) {
        phone.server[uid] = 100;
      }
      phone.servedFromCache.add(3);
      expect(await fetchOfficialAllTimeUnits(uids, firestore: phone.db),
          isEmpty);
      expect(phone.reads, 3);
    });
  });

  group('on the screen', () {
    late List<(Set<String>, Completer<Map<String, int>>)> reads;
    setUp(() => reads = <(Set<String>, Completer<Map<String, int>>)>[]);

    /// Delivers any answer, then draws what it changed. The first pump only
    /// delivers it, because nothing has asked for a frame yet. Without the
    /// second, a check that an answer is IGNORED could never fail.
    Future<void> drawAnswer(WidgetTester tester) async {
      await tester.pump();
      await tester.pump();
    }

    Widget list(Set<String> uids) => Directionality(
          textDirection: TextDirection.ltr,
          child: OfficialScoresBuilder(
            uids: uids,
            fetch: (Set<String> asked) {
              reads.add((asked, Completer<Map<String, int>>()));
              return reads.last.$2.future;
            },
            builder: (_, Map<String, int> units) {
              final List<String> order = uids.toList()
                ..sort((String a, String b) => compareBuddies(
                      (units: units[a] ?? 0, username: a),
                      (units: units[b] ?? 0, username: b),
                    ));
              return Text(<String>[
                for (final String u in order)
                  '$u ${buddyScoreLabel(units[u] ?? 0)}',
              ].join(', '));
            },
          ),
        );

    const String waiting = 'amy RE Pts: —, bea RE Pts: —';
    const String scored = 'bea RE Pts: 9, amy RE Pts: 5';

    testWidgets('dashes in username order, until the server answers',
        (WidgetTester tester) async {
      await tester.pumpWidget(list(<String>{'bea', 'amy'}));
      expect(find.text(waiting), findsOneWidget);
      reads.single.$2.complete(<String, int>{'amy': 500, 'bea': 900});
      await drawAnswer(tester);
      expect(find.text(scored), findsOneWidget);

      // Rebuilding with the same people neither reads nor clears anything.
      await tester.pumpWidget(list(<String>{'amy', 'bea'}));
      expect(reads, hasLength(1));
      expect(find.text(scored), findsOneWidget);
    });

    testWidgets('reopening the app clears the scores, and a failure keeps it so',
        (WidgetTester tester) async {
      Future<void> reopen() async {
        for (final AppLifecycleState state in <AppLifecycleState>[
          AppLifecycleState.inactive,
          AppLifecycleState.hidden,
          AppLifecycleState.paused,
          AppLifecycleState.hidden,
          AppLifecycleState.inactive,
          AppLifecycleState.resumed,
        ]) {
          tester.binding.handleAppLifecycleStateChanged(state);
        }
        await drawAnswer(tester);
      }

      await tester.pumpWidget(list(<String>{'amy', 'bea'}));
      reads.single.$2.complete(<String, int>{'amy': 500, 'bea': 900});
      await drawAnswer(tester);
      expect(find.text(scored), findsOneWidget);

      await reopen();
      expect(reads, hasLength(2));
      expect(find.text(waiting), findsOneWidget);
      reads.last.$2.complete(const <String, int>{}); // offline
      await drawAnswer(tester);
      expect(find.text(waiting), findsOneWidget);

      await reopen();
      reads.last.$2.completeError(StateError('offline'));
      await drawAnswer(tester);
      expect(find.text(waiting), findsOneWidget);

      await reopen();
      reads.last.$2.complete(<String, int>{'bea': 900}); // amy has opted out
      await drawAnswer(tester);
      expect(find.text('bea RE Pts: 9, amy RE Pts: —'), findsOneWidget);
    });

    testWidgets('when the people change, an earlier answer is ignored',
        (WidgetTester tester) async {
      await tester.pumpWidget(list(<String>{'amy', 'bea'}));
      reads.single.$2.complete(<String, int>{'amy': 500, 'bea': 900});
      await drawAnswer(tester);

      await tester.pumpWidget(list(<String>{'amy', 'cam'}));
      expect(find.text('amy RE Pts: —, cam RE Pts: —'), findsOneWidget,
          reason: 'cleared in the same frame');
      await tester.pumpWidget(list(<String>{'amy', 'dee'}));
      expect(reads.map((r) => r.$1), <Set<String>>[
        <String>{'amy', 'bea'},
        <String>{'amy', 'cam'},
        <String>{'amy', 'dee'},
      ]);
      reads[2].$2.complete(<String, int>{'dee': 300});
      await drawAnswer(tester);
      reads[1].$2.complete(<String, int>{'amy': 500, 'cam': 100});
      await drawAnswer(tester);
      expect(find.text('dee RE Pts: 3, amy RE Pts: —'), findsOneWidget);
    });

    // CR11.a: the list stays mounted while a profile opened from it is on
    // top. Coming back must never show a score from before, even offline.
    testWidgets(
        'returning from a profile clears the scores until the server answers again',
        (WidgetTester tester) async {
      final GlobalKey<NavigatorState> nav = GlobalKey<NavigatorState>();
      await tester.pumpWidget(MaterialApp(
        navigatorKey: nav,
        home: Scaffold(body: list(<String>{'amy', 'bea'})),
      ));
      reads.single.$2.complete(<String, int>{'amy': 500, 'bea': 900});
      await drawAnswer(tester);
      expect(find.text(scored), findsOneWidget);

      Future<void> openProfileAndReturn() async {
        // As the real screen does: a profile pushed on top of the list.
        nav.currentState!.push(MaterialPageRoute<void>(
            builder: (_) => const Scaffold(body: Text('profile'))));
        await tester.pumpAndSettle();
        expect(find.text('profile'), findsOneWidget);
        nav.currentState!.pop();
        await tester.pump();
        // Cleared at once, not after the next answer.
        expect(find.text(scored), findsNothing);
        await tester.pumpAndSettle();
      }

      // Bea withdraws while her profile is open. Then the phone is offline.
      await openProfileAndReturn();
      expect(reads, hasLength(2), reason: 'read again on return');
      expect(find.text(waiting), findsOneWidget);
      reads[1].$2.completeError(StateError('offline'));
      await drawAnswer(tester);
      expect(find.text(waiting), findsOneWidget, reason: 'a failure stays cleared');

      // Online again, the server leaves Bea out. An older answer that
      // arrives late is never shown.
      await openProfileAndReturn();
      expect(reads, hasLength(3));
      await openProfileAndReturn();
      expect(reads, hasLength(4));
      reads[2].$2.complete(<String, int>{'amy': 500, 'bea': 900});
      await drawAnswer(tester);
      expect(find.text(waiting), findsOneWidget, reason: 'an earlier read is ignored');
      reads[3].$2.complete(<String, int>{'amy': 500});
      await drawAnswer(tester);
      expect(find.text('amy RE Pts: 5, bea RE Pts: —'), findsOneWidget);

      // A read still running when a profile opens, answered while it is
      // open, is never shown after returning either.
      await openProfileAndReturn();
      expect(reads, hasLength(5));
      nav.currentState!.push(MaterialPageRoute<void>(
          builder: (_) => const Scaffold(body: Text('profile'))));
      await tester.pumpAndSettle();
      reads[4].$2.complete(<String, int>{'amy': 500, 'bea': 900});
      await drawAnswer(tester);
      nav.currentState!.pop();
      await tester.pump();
      expect(find.text(waiting), findsOneWidget, reason: 'the answer from before is gone');
      await tester.pumpAndSettle();
      expect(reads, hasLength(6));
      reads[5].$2.complete(<String, int>{'amy': 500, 'bea': 900});
      await drawAnswer(tester);
      expect(find.text(scored), findsOneWidget, reason: 'a fresh confirmation is shown');
    });

    testWidgets('an answer after the list has closed is ignored',
        (WidgetTester tester) async {
      await tester.pumpWidget(list(<String>{'amy', 'bea'}));
      await tester.pumpWidget(const SizedBox());
      reads.single.$2.complete(<String, int>{'amy': 500});
      await drawAnswer(tester);
      expect(tester.takeException(), isNull);
    });
  });

  test('the buddy list uses these, and never the old field', () {
    final src = File('lib/approve_requests_screen.dart').readAsStringSync();
    expect(
        src,
        matches(RegExp(r'OfficialScoresBuilder\(\s*uids: buddyUids,\s*'
            r'builder: \(context, officialUnits\)')));
    expect(src, isNot(contains('fetch:')), reason: 'the real reader');
    expect(src, contains('compareBuddies('));
    expect(src, isNot(contains("['rePoints']")));
  });
}
