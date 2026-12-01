/// The scores that rank a buddy list: the official All Time RE Points, as on
/// the server's leaderboard.
///
/// The list used to rank people by `users_public.rePoints`. That field adds up
/// each lift's best score ever, as calculated by older app versions, and
/// current versions no longer update it. The official equivalent is each
/// person's All Time entry. Any signed-in user can read it, and only the
/// server writes it. Never mix the two: they use different formulas.
library;

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/foundation.dart';

import '../leaderboard/leaderboard_models.dart';

/// Each person's official All Time total, in [LeaderboardEntry] units.
///
/// Anyone without an entry is left out: they have no points yet, or have
/// chosen not to appear on leaderboards. If any read fails, the result is
/// empty. Showing only some scores would put people in the wrong order.
Future<Map<String, int>> fetchOfficialAllTimeUnits(
  Set<String> uids, {
  FirebaseFirestore? firestore,
}) async {
  final Map<String, int> units = <String, int>{};
  try {
    final CollectionReference<Map<String, dynamic>> entries =
        (firestore ?? FirebaseFirestore.instance)
            .collection('leaderboards')
            .doc(kAllTimePeriodKey)
            .collection('entries');
    const int chunk = 10;
    final List<String> ids = uids.toList();
    for (int i = 0; i < ids.length; i += chunk) {
      final QuerySnapshot<Map<String, dynamic>> snap = await entries
          .where(FieldPath.documentId,
              whereIn: ids.sublist(i, (i + chunk).clamp(0, ids.length)))
          .get();
      for (final d in snap.docs) {
        final LeaderboardEntry? e =
            LeaderboardEntry.fromMap(d.id, d.data(), rank: 0);
        if (e != null && e.totalPointsUnits > 0) {
          units[d.id] = e.totalPointsUnits;
        }
      }
    }
    return units;
  } catch (e) {
    debugPrint('[Buddies] official scores unavailable: $e');
    return const <String, int>{};
  }
}

/// Highest official score first, then username. Nobody without a score is
/// placed above someone who has one.
int compareBuddies(
  ({int units, String username}) a,
  ({int units, String username}) b,
) {
  final int byScore = b.units.compareTo(a.units);
  return byScore != 0
      ? byScore
      : a.username.toLowerCase().compareTo(b.username.toLowerCase());
}

/// "RE Pts: 1235", or "RE Pts: —" without a score.
String buddyScoreLabel(int units) =>
    units > 0 ? 'RE Pts: ${(units / 100).toStringAsFixed(0)}' : 'RE Pts: —';
