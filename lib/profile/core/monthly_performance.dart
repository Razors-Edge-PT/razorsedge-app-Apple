/// The profile's THIS MONTH section: the credited daily winners behind the
/// athlete's monthly leaderboard total.
///
/// Read from `users_showcase_monthly/{uid}`, which the server builds
/// from the same day scores, in the same transaction, as the leaderboard entry
/// (functions/leaderboard/monthly_performance.js). Nothing is scored here.
/// Every total is a sum of the server's integer point units, and a month whose
/// rows do not add up exactly to its totals is not shown at all.
///
/// ── Zero is never a guess ───────────────────────────────────────────────────
/// The snapshot stores the current New Zealand month AND the next one, each
/// explicitly, so a new month is a server record from its first minute. A
/// month that is missing, unreadable, or only known to be empty from this
/// device's cache is [MonthlyStatus.notReady], [MonthlyStatus.stale] or
/// [MonthlyStatus.waiting] — never a zero total.
library;

import 'nz_calendar.dart';
import 're_catalog.dart';
import 'showcase_models.dart';

/// The snapshot's schema.
const String kProfileMonthlySchema = 'profileMonthlyV1';

/// The snapshot shape this build understands.
const int kProfileMonthlyVersion = 1;

/// One credited date: the exercise that won its category that day, the set it
/// was scored from, and the points credited.
class MonthlyScore {
  const MonthlyScore({
    required this.record,
    required this.displayName,
    required this.pointsUnits,
  });

  /// The winning set. Its E1RM and bodyweight are those it was scored with.
  final ShowcaseRecord record;

  /// The catalogue's canonical name, or the server's for an exercise this
  /// build does not know yet.
  final String displayName;

  /// In 1/10,000 points.
  final int pointsUnits;

  String get dateKey => record.dateKey;
  String get exerciseId => record.exerciseId;

  /// Null when it was not recorded — never zero.
  double? get e1rmKg => record.e1rm > 0 ? record.e1rm : null;

  /// The weigh-in used for this date. Null when it was not recorded.
  double? get bodyweightKg => record.bodyweightKg;

  bool get bodyweightLoaded => isReBodyweightLoadedSlot(record.slot);

  static MonthlyScore? _fromMap(Object? raw) {
    if (raw is! Map) return null;
    final ShowcaseRecord? record = ShowcaseRecord.fromMap(raw);
    final Object? units = raw['pointsUnits'];
    final Object? name = raw['displayName'];
    if (record == null ||
        raw['weight'] is! num ||
        record.reps <= 0 ||
        record.exerciseId.isEmpty ||
        units is! int ||
        units <= 0) {
      return null;
    }
    final String? displayName = reExerciseById(record.exerciseId)?.displayName ??
        (name is String && name.isNotEmpty ? name : null);
    if (displayName == null) return null;
    return MonthlyScore(
        record: record, displayName: displayName, pointsUnits: units);
  }
}

/// A set of credited scores with their total: a whole category, or one
/// exercise's share of it.
class MonthlyScores {
  MonthlyScores(this.history)
      : totalUnits = history.fold(
            0, (int sum, MonthlyScore s) => sum + s.pointsUnits);

  /// Newest first; at most one per date.
  final List<MonthlyScore> history;
  final int totalUnits;

  /// The highest single credited score; the earlier date when equal.
  MonthlyScore? get best {
    MonthlyScore? best;
    for (final MonthlyScore s in history) {
      if (best == null || s.pointsUnits >= best.pointsUnits) best = s;
    }
    return best;
  }

  /// Only [exerciseId]'s scores; everything when null.
  MonthlyScores forExercise(String? exerciseId) => exerciseId == null
      ? this
      : MonthlyScores(history
          .where((MonthlyScore s) => s.exerciseId == exerciseId)
          .toList(growable: false));
}

/// One whole month.
class MonthlyPerformance {
  const MonthlyPerformance._({
    required this.periodKey,
    required this.isPartial,
    required this.totalUnits,
    required this.categories,
  });

  final String periodKey;

  /// Points are complete, but some set's details were never recorded.
  final bool isPartial;

  /// Every category together, whatever each card is filtered to.
  final int totalUnits;

  /// Every [kReCategories] key, in display order.
  final Map<String, MonthlyScores> categories;

  bool get isEmpty => totalUnits == 0;

  /// Parses one month, or null when anything in it is malformed or its rows do
  /// not add up exactly to its totals.
  static MonthlyPerformance? _fromMap(String periodKey, Object? raw) {
    if (raw is! Map || raw['periodKey'] != periodKey) return null;
    final Object? status = raw['status'];
    final Object? cats = raw['categories'];
    if ((status != 'ready' && status != 'partial') || cats is! Map) return null;

    int total = 0;
    final Map<String, MonthlyScores> categories = <String, MonthlyScores>{};
    for (final ReCategory category in kReCategories) {
      final Object? rawCategory = cats[category.key];
      final Object? rows = rawCategory is Map ? rawCategory['history'] : null;
      if (rawCategory is! Map || rows is! List) return null;
      final List<MonthlyScore> history = <MonthlyScore>[];
      for (final Object? row in rows) {
        final MonthlyScore? score = MonthlyScore._fromMap(row);
        if (score == null || !score.dateKey.startsWith('$periodKey-')) {
          return null;
        }
        history.add(score);
      }
      history.sort((MonthlyScore a, MonthlyScore b) =>
          b.dateKey.compareTo(a.dateKey));
      final int dates =
          history.map((MonthlyScore s) => s.dateKey).toSet().length;
      final MonthlyScores scores =
          MonthlyScores(List<MonthlyScore>.unmodifiable(history));
      if (dates != history.length ||
          scores.totalUnits != rawCategory['totalPointsUnits']) {
        return null;
      }
      categories[category.key] = scores;
      total += scores.totalUnits;
    }
    if (total != raw['totalPointsUnits']) return null;
    return MonthlyPerformance._(
      periodKey: periodKey,
      isPartial: status == 'partial',
      totalUnits: total,
      categories: Map<String, MonthlyScores>.unmodifiable(categories),
    );
  }
}

/// The published snapshot: the months it covers, by period key.
class MonthlySnapshot {
  const MonthlySnapshot._(this._months, this.formulaVersion);

  final String? formulaVersion;

  /// A month that is present but unusable maps to null.
  final Map<String, MonthlyPerformance?> _months;

  bool covers(String periodKey) => _months.containsKey(periodKey);

  MonthlyPerformance? month(String periodKey) => _months[periodKey];

  /// Parses the document; null when it is absent, malformed, or of another
  /// version.
  static MonthlySnapshot? fromMap(Object? raw) {
    if (raw is! Map ||
        raw['schema'] != kProfileMonthlySchema ||
        raw['version'] != kProfileMonthlyVersion) {
      return null;
    }
    final Object? months = raw['months'];
    if (months is! Map) return null;
    return MonthlySnapshot._(
      <String, MonthlyPerformance?>{
        for (final MapEntry<Object?, Object?> e in months.entries)
          if (e.key case final String key)
            key: MonthlyPerformance._fromMap(key, e.value),
      },
      raw['formulaVersion'] is String ? raw['formulaVersion'] as String : null,
    );
  }
}

/// What reading the friend-gated document gave.
class MonthlySource {
  /// The read has not answered yet.
  const MonthlySource.pending()
      : snapshot = null,
        isDenied = false,
        isAnswered = false,
        isFromCache = false;

  /// This account may not read it.
  const MonthlySource.denied()
      : snapshot = null,
        isDenied = true,
        isAnswered = true,
        isFromCache = false;

  /// It answered, with a usable [snapshot] or without one.
  const MonthlySource.answered(this.snapshot, {required this.isFromCache})
      : isDenied = false,
        isAnswered = true;

  final MonthlySnapshot? snapshot;
  final bool isDenied;
  final bool isAnswered;

  /// This device's saved copy, not confirmed by the server.
  final bool isFromCache;
}

enum MonthlyStatus {
  /// Nothing has answered yet.
  loading,

  /// Only an unconfirmed saved copy is available, and it cannot be shown: it
  /// has nothing to show, or this account's access must be confirmed first.
  waiting,

  /// This account may not see it.
  denied,

  /// The listener failed before anything could be shown.
  failed,

  /// The server has not prepared a (readable) snapshot for this athlete.
  notReady,

  /// The server's snapshot does not cover the current month.
  stale,

  /// The server confirms that nothing has been credited this month.
  empty,

  /// There are credited scores.
  ready,
}

/// The THIS MONTH section, resolved for the current New Zealand month.
class MonthlyView {
  const MonthlyView._(
    this.periodKey,
    this.status, {
    this.month,
    this.isSavedCopy = false,
    this.formulaVersion,
  });

  /// The current month — always, whatever month the data is for.
  final String periodKey;
  final MonthlyStatus status;

  /// Set only when [status] is [MonthlyStatus.empty] or [MonthlyStatus.ready].
  final MonthlyPerformance? month;
  final String? formulaVersion;

  /// [month] may be out of date: it is this device's saved copy, or its
  /// listener has since failed.
  final bool isSavedCopy;

  /// [mayUseCache] is whether the viewer's access is already known (the owner,
  /// or a currently confirmed friend). Anyone else is shown only what the
  /// server has just allowed: the saved copy outlives a sign-out and the end
  /// of a friendship.
  static MonthlyView resolve(
    MonthlySource source, {
    required DateTime now,
    required bool mayUseCache,
    bool listenerFailed = false,
  }) =>
      resolvePeriod(
        source,
        period: nzPeriodKey(now),
        mayUseCache: mayUseCache,
        listenerFailed: listenerFailed,
      );

  static MonthlyView resolvePeriod(
    MonthlySource source, {
    required String period,
    required bool mayUseCache,
    bool listenerFailed = false,
  }) {
    MonthlyView as(MonthlyStatus status) => MonthlyView._(period, status);

    if (source.isDenied) return as(MonthlyStatus.denied);
    if (!source.isAnswered) {
      return as(listenerFailed ? MonthlyStatus.failed : MonthlyStatus.loading);
    }
    final bool unconfirmed = source.isFromCache || listenerFailed;
    final MonthlyPerformance? month = source.snapshot?.month(period);
    if (unconfirmed && (!mayUseCache || month == null || month.isEmpty)) {
      return as(listenerFailed ? MonthlyStatus.failed : MonthlyStatus.waiting);
    }
    if (month == null) {
      final bool covered = source.snapshot?.covers(period) ?? true;
      return as(covered ? MonthlyStatus.notReady : MonthlyStatus.stale);
    }
    return MonthlyView._(
      period,
      month.isEmpty ? MonthlyStatus.empty : MonthlyStatus.ready,
      month: month,
      isSavedCopy: unconfirmed,
      formulaVersion: source.snapshot?.formulaVersion,
    );
  }
}
