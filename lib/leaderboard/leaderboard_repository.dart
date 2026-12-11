/// Reads the server-ranked leaderboard.
///
/// ── Server-side ranking ─────────────────────────────────────────────────────
/// `leaderboards/{periodKey}/entries` is ordered BY FIRESTORE:
///   totalPointsUnits desc, tieBreakDateKey asc (the day the total was
///   reached — earlier wins), uid asc
/// so equal totals always rank the same way and the client never sorts a
/// whole list. Rows with no points are excluded by the query. The app shows
/// only the top [LeaderboardRepository.boardSize] of each board; pages are
/// cursor-based (startAfterDocument) and ranks continue across pages.
///
/// Backed by the composite index in firestore.indexes.json. Reads go through
/// Firestore's own persistence, so a leaderboard seen once still opens
/// offline (the page then reports [LeaderboardPageResult.isFromCache]).
library;

import 'package:cloud_firestore/cloud_firestore.dart';

import '../profile/core/nz_calendar.dart';
import '../profile/data/profile_repository.dart'
    show ShowcaseSource, kShowcaseV2Field;
import '../profile/core/showcase_v2_models.dart';
import '../profile/ui/record_presentation.dart';
import '../profile/ui/units.dart';
import '../units/exercise_unit_registry.dart';
import '../units/weight_unit.dart';
import 'leaderboard_medals.dart';
import 'leaderboard_models.dart';

class LeaderboardRepository {
  LeaderboardRepository(
      {FirebaseFirestore? firestore, DateTime Function()? clock})
      : _db = firestore ?? FirebaseFirestore.instance,
        _clock = clock ?? DateTime.now;

  final FirebaseFirestore _db;
  final DateTime Function() _clock;

  /// Default page size for [fetchPage].
  static const int pageSize = 50;

  /// Both boards (This Month and All Time) show ranks 1–[boardSize] only:
  /// the app never queries or shows a row below it. Server data is untouched.
  static const int boardSize = 20;

  /// The period key [period] resolves to right now.
  String periodKey(LeaderboardPeriod period) => periodKeyFor(period, _clock());

  String get latestHistoricalMonth => latestCompletedNzMonth(_clock());

  /// The oldest recorded board parent, with one bounded indexed read.
  Future<String?> fetchOldestHistoricalMonth() async {
    final snapshot = await _db
        .collection('leaderboards')
        .where('kind', isEqualTo: 'month')
        .where(FieldPath.documentId, isLessThanOrEqualTo: latestHistoricalMonth)
        .orderBy(FieldPath.documentId)
        .limit(1)
        .get();
    final String? key = snapshot.docs.firstOrNull?.id;
    return key != null && isMonthKey(key) ? key : null;
  }

  /// A direct read of the recorded raw points (including outside the top 20).
  Future<Map<String, dynamic>?> fetchHistoricalEntry(
    String month,
    String uid,
  ) async {
    await _checkHistoricalMonth(month);
    final snapshot = await _db
        .collection('leaderboards')
        .doc(month)
        .collection('entries')
        .doc(uid)
        .get();
    return snapshot.data();
  }

  Future<LeaderboardPageResult> fetchHistoricalPage(
    String month, {
    required LeaderboardSexFilter sex,
    bool ageAdjusted = false,
  }) async {
    final int? finalisedAt = await _checkHistoricalMonth(month);
    if (sex != LeaderboardSexFilter.all) {
      return _fetchSexPage(
        month,
        sex,
        ageAdjusted: ageAdjusted,
        completedMonth: true,
        finalisedAt: finalisedAt,
      );
    }
    return ageAdjusted
        ? _fetchAgePage(month, limit: boardSize)
        : _fetchPage(month, limit: boardSize);
  }

  Future<int?> _checkHistoricalMonth(String month) async {
    if (!isMonthKey(month) || month.compareTo(latestHistoricalMonth) > 0) {
      throw ArgumentError.value(month, 'month');
    }
    // The accepted closer writes the final stamp atomically with the rows.
    // A formula-marked board still awaiting that stamp must not be presented
    // as the completed result. Legacy boards have no marker.
    final snapshot = await _db.collection('leaderboards').doc(month).get();
    final fields = snapshot.data();
    final Object? finalStamp = fields?['final'];
    if (fields?['entryGeneration'] != null && finalStamp is! Map) {
      throw const HistoricalMonthPending();
    }
    final Object? at = finalStamp is Map ? finalStamp['atMs'] : null;
    return at is int ? at : null;
  }

  Query<Map<String, dynamic>> _query(String key) => _db
      .collection('leaderboards')
      .doc(key)
      .collection('entries')
      .where('totalPointsUnits', isGreaterThan: 0)
      .orderBy('totalPointsUnits', descending: true)
      .orderBy('tieBreakDateKey')
      .orderBy('uid');

  /// One page of [period]. [after] is the previous page's cursor; [startRank]
  /// is the rank of its first row.
  Future<LeaderboardPageResult> fetchPage(
    LeaderboardPeriod period, {
    Object? after,
    int startRank = 1,
    int limit = pageSize,
  }) =>
      _fetchPage(
        periodKey(period),
        after: after,
        startRank: startRank,
        limit: limit,
      );

  Future<LeaderboardPageResult> _fetchPage(
    String key, {
    Object? after,
    int startRank = 1,
    required int limit,
  }) async {
    Query<Map<String, dynamic>> q = _query(key).limit(limit);
    if (after is DocumentSnapshot) q = q.startAfterDocument(after);
    final QuerySnapshot<Map<String, dynamic>> snap = await q.get();
    final List<LeaderboardEntry> entries = <LeaderboardEntry>[];
    int rank = startRank;
    for (final QueryDocumentSnapshot<Map<String, dynamic>> doc in snap.docs) {
      final LeaderboardEntry? e =
          LeaderboardEntry.fromMap(doc.id, doc.data(), rank: rank);
      if (e == null) continue;
      entries.add(e);
      rank += 1;
    }
    return LeaderboardPageResult(
      entries: entries,
      hasMore: snap.docs.length == limit,
      cursor: snap.docs.isEmpty ? after : snap.docs.last,
      isFromCache: snap.metadata.isFromCache,
    );
  }

  /// The top [limit] of [period]'s optional AGE-ADJUSTED view: every eligible
  /// athlete is ranked server-side (adjusted total desc, the raw tie date,
  /// uid) and only complete entries of the current age model are queried — the
  /// raw top 20 is never re-sorted locally.
  Future<LeaderboardPageResult> fetchAgePage(
    LeaderboardPeriod period, {
    int limit = boardSize,
  }) =>
      _fetchAgePage(periodKey(period), limit: limit);

  Future<LeaderboardPageResult> _fetchAgePage(
    String key, {
    required int limit,
  }) async {
    final QuerySnapshot<Map<String, dynamic>> snap = await _db
        .collection(kLeaderboardsAgeCollection)
        .doc(key)
        .collection('entries')
        .where('ageModelVersion', isEqualTo: kAgeModelVersion)
        .where('ageComplete', isEqualTo: true)
        .orderBy('adjustedTotalUnits', descending: true)
        .orderBy('tieBreakDateKey')
        .orderBy('uid')
        .limit(limit)
        .get();
    final List<LeaderboardEntry> entries = <LeaderboardEntry>[];
    int rank = 1;
    for (final QueryDocumentSnapshot<Map<String, dynamic>> doc in snap.docs) {
      final LeaderboardEntry? e =
          ageEntryFromMap(doc.id, doc.data(), rank: rank);
      if (e == null) continue;
      entries.add(e);
      rank += 1;
    }
    return LeaderboardPageResult(
      entries: entries,
      hasMore: false,
      isFromCache: snap.metadata.isFromCache,
    );
  }

  /// Server-generated top 20 of the selected sex, across the full ranked
  /// pool. One document; no filtering of the overall top 20, private profile
  /// reads, new indexes or client-side scoring. Published hourly with the web.
  Future<LeaderboardPageResult> fetchSexPage(
    LeaderboardPeriod period,
    LeaderboardSexFilter sex, {
    bool ageAdjusted = false,
    int limit = boardSize,
  }) async {
    if (sex == LeaderboardSexFilter.all) {
      return ageAdjusted
          ? fetchAgePage(period, limit: limit)
          : fetchPage(period, limit: limit);
    }
    return _fetchSexPage(
      periodKey(period),
      sex,
      ageAdjusted: ageAdjusted,
      limit: limit,
    );
  }

  Future<LeaderboardPageResult> _fetchSexPage(
    String key,
    LeaderboardSexFilter sex, {
    required bool ageAdjusted,
    int limit = boardSize,
    bool completedMonth = false,
    int? finalisedAt,
  }) async {
    final DocumentSnapshot<Map<String, dynamic>> snap = await _db
        .collection(ageAdjusted ? kLeaderboardsAgeCollection : 'leaderboards')
        .doc('${key}_${sex.name}')
        .get();
    final Map<String, dynamic>? data = snap.data();
    final Object? rows = data?['entries'];
    if (data == null ||
        data['sexBoardSchemaVersion'] != 1 ||
        data['periodKey'] != key ||
        data['sexFilter'] != sex.name ||
        data['view'] != (ageAdjusted ? 'age' : 'raw') ||
        rows is! List ||
        rows.length > boardSize ||
        (ageAdjusted && data['ageModelVersion'] != kAgeModelVersion)) {
      if (completedMonth) throw const HistoricalFilterUnavailable();
      throw StateError('Sex-filtered leaderboard unavailable');
    }
    final DateTime? generatedAt = DateTime.tryParse(
      data['generatedAt'] is String ? data['generatedAt'] as String : '',
    );
    // A live snapshot can still be fresh after midnight. Only use a
    // publication made after the month ended and, when stamped, after closing.
    if (completedMonth &&
        (generatedAt == null ||
            nzPeriodKey(generatedAt).compareTo(key) <= 0 ||
            (finalisedAt != null &&
                generatedAt.millisecondsSinceEpoch < finalisedAt))) {
      throw const HistoricalFilterUnavailable();
    }
    // Seen-once boards remain available offline, matching the normal board.
    if (generatedAt == null ||
        ((completedMonth || !snap.metadata.isFromCache) &&
            _clock().difference(generatedAt).inMinutes > 150)) {
      if (completedMonth) throw const HistoricalFilterUnavailable();
      throw StateError('Sex-filtered leaderboard needs an update');
    }
    final List<LeaderboardEntry> entries = <LeaderboardEntry>[];
    for (final Object? row in rows.take(limit)) {
      if (row is! Map) throw StateError('Invalid leaderboard row');
      final Map<String, dynamic> fields = Map<String, dynamic>.from(row);
      final Object? uid = fields['uid'];
      if (uid is! String || uid.isEmpty) throw StateError('Invalid athlete');
      final LeaderboardEntry? entry = ageAdjusted
          ? ageEntryFromMap(uid, fields, rank: entries.length + 1)
          : LeaderboardEntry.fromMap(uid, fields, rank: entries.length + 1);
      if (entry == null) throw StateError('Invalid leaderboard score');
      entries.add(entry);
    }
    return LeaderboardPageResult(
      entries: entries,
      hasMore: false,
      isFromCache: snap.metadata.isFromCache,
    );
  }

  /// [period]'s board extras: the raw-board silver set and the age view's
  /// counts. ONE small server-written document.
  Future<LeaderboardBoardInfo> fetchBoardInfo(LeaderboardPeriod period) =>
      fetchBoardInfoForKey(periodKey(period));

  Future<LeaderboardBoardInfo> fetchBoardInfoForKey(String key) async {
    final DocumentSnapshot<Map<String, dynamic>> snap =
        await _db.collection(kLeaderboardsAgeCollection).doc(key).get();
    return LeaderboardBoardInfo.fromMap(
      snap.data(),
      isFromCache: snap.metadata.isFromCache,
    );
  }

  /// The category medals of [period]: ONE small server-written document per
  /// board. Like the entries it goes through Firestore's persistence, so a
  /// board's medals seen once are still shown offline.
  Future<LeaderboardMedals> fetchMedals(LeaderboardPeriod period) =>
      fetchMedalsForKey(periodKey(period));

  Future<LeaderboardMedals> fetchMedalsForKey(String key) async {
    final DocumentSnapshot<Map<String, dynamic>> snap =
        await _db.collection(kLeaderboardMedalsCollection).doc(key).get();
    return LeaderboardMedals.fromMap(key, snap.data(),
        isFromCache: snap.metadata.isFromCache);
  }

  /// "Bench Press, Barbell — 158.5 kg × 9" for an all-time [medal], from the
  /// medallist's profile showcase (in the owner's unit) — or null when that
  /// record is not published, no longer the one the medal names, or the
  /// viewer may not see that athlete's showcase (not a friend: the load and
  /// reps are training detail, not leaderboard data).
  Future<String?> fetchMedalRecordSource(LeaderboardMedal medal) async {
    final String? exerciseId = medal.exerciseId;
    if (!medal.isAllTime || exerciseId == null) return null;
    final ShowcaseSource source = await ShowcaseSource.read(_db, medal.uid);
    final Map<String, dynamic> pub =
        (await _db.collection('users_public').doc(medal.uid).get()).data() ??
            const <String, dynamic>{};
    final ProfileShowcaseV2? showcase =
        ProfileShowcaseV2.fromMap(source.fieldsFor(pub)[kShowcaseV2Field]);
    if (showcase == null) return null;
    for (final category in showcase.categories) {
      for (final e in category.exercises) {
        if (e.exercise.exerciseId != exerciseId) continue;
        final record = e.pointsRecord;
        final double? points = e.rePoints;
        if (record == null || points == null) return null;
        // The medal's own record only — never a newer, different one.
        if ((points * kRePointUnits).round() != medal.pointsUnits) return null;
        final ExerciseWeightUnit unit = ExerciseUnits.parsePublished(
                pub['exerciseWeightUnits'])[exerciseId] ??
            ExerciseWeightUnit.kg;
        return presentShowcaseRecord(
                record: record, isE1rm: false, units: WeightUnits.of(unit))
            .source;
      }
    }
    return null;
  }
}

/// This historical month has no usable published snapshot for the filter.
class HistoricalFilterUnavailable implements Exception {
  const HistoricalFilterUnavailable();
}

class HistoricalMonthPending implements Exception {
  const HistoricalMonthPending();
}
