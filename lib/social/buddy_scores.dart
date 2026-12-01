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
import 'package:flutter/widgets.dart';

import '../leaderboard/leaderboard_models.dart';

/// Each person's official All Time total, in [LeaderboardEntry] units.
///
/// Anyone without an entry is left out: they have no points yet, or have
/// chosen not to appear on leaderboards. This device may still have the entry
/// of someone who has since opted out, so only the server's answer is used,
/// never the cache. If any read fails, the result is empty. Showing only some
/// scores would put people in the wrong order.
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
          .get(const GetOptions(source: Source.server));
      if (snap.metadata.isFromCache) {
        throw StateError('not confirmed by the server');
      }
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

/// Builds with the official scores of [uids]. There are none until the server
/// has answered, so the list shows dashes in username order until then.
///
/// Scores are cleared and read again when the people change or the app is
/// reopened, because someone may have opted out since. If that read fails,
/// they stay cleared.
class OfficialScoresBuilder extends StatefulWidget {
  const OfficialScoresBuilder({
    super.key,
    required this.uids,
    required this.builder,
    this.fetch = fetchOfficialAllTimeUnits,
  });

  final Set<String> uids;
  final Widget Function(BuildContext context, Map<String, int> units) builder;
  final Future<Map<String, int>> Function(Set<String> uids) fetch;

  @override
  State<OfficialScoresBuilder> createState() => _OfficialScoresBuilderState();
}

class _OfficialScoresBuilderState extends State<OfficialScoresBuilder> {
  late final AppLifecycleListener _lifecycle;
  Map<String, int> _units = const <String, int>{};
  int _request = 0;

  @override
  void initState() {
    super.initState();
    _lifecycle = AppLifecycleListener(onResume: () => setState(_read));
    _read();
  }

  @override
  void didUpdateWidget(OfficialScoresBuilder old) {
    super.didUpdateWidget(old);
    if (!setEquals(old.uids, widget.uids)) _read();
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    super.dispose();
  }

  /// Clears the scores, then reads them. Only the latest read counts.
  void _read() {
    final int request = ++_request;
    _units = const <String, int>{};
    widget.fetch(widget.uids).then((Map<String, int> units) {
      if (mounted && request == _request) setState(() => _units = units);
    }, onError: (Object error) {
      debugPrint('[Buddies] official scores unavailable: $error');
    });
  }

  @override
  Widget build(BuildContext context) => widget.builder(context, _units);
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
