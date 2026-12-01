// The buddy list is ranked by official All Time RE Points (owner decision D6).
//
// It must use the server's leaderboard, never `users_public.rePoints`, which
// older app versions calculated. Anyone who has chosen not to appear on
// leaderboards has no entry there, so no score is shown for them.

import 'dart:io';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:fake_cloud_firestore/fake_cloud_firestore.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/leaderboard/leaderboard_models.dart';
import 'package:localtest222/social/buddy_scores.dart';

// ignore: subtype_of_sealed_class
class _OfflineDb extends Fake implements FirebaseFirestore {
  @override
  CollectionReference<Map<String, dynamic>> collection(String path) =>
      throw FirebaseException(plugin: 'cloud_firestore', code: 'unavailable');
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

  test('the buddy list uses these, and never the old field', () {
    final src = File('lib/approve_requests_screen.dart').readAsStringSync();
    expect(src, contains('fetchOfficialAllTimeUnits(buddyUids)'));
    expect(src, contains('compareBuddies('));
    expect(src, isNot(contains("['rePoints']")));
  });
}
