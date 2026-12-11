import '../../leaderboard/leaderboard_models.dart';
import 'monthly_performance.dart';
import 're_catalog.dart';

/// The recorded raw leaderboard fields a historical profile can display.
class HistoricalPerformance {
  const HistoricalPerformance._(
    this.totalUnits,
    this.categoryTotals,
    this.contributions,
    this.formulaVersion,
  );

  final int totalUnits;
  final Map<String, int> categoryTotals;
  final Map<String, List<MonthlyExerciseContribution>> contributions;
  final String? formulaVersion;

  static HistoricalPerformance? fromMap(
    String month,
    String uid,
    Map<String, dynamic>? data,
  ) {
    if (data == null ||
        (data['periodKey'] != null && data['periodKey'] != month) ||
        (data['uid'] != null && data['uid'] != uid)) {
      return null;
    }
    final Object? total = data['totalPointsUnits'];
    if (total is! num || !total.isFinite || total < 0) return null;
    final Object? rawCategories = data['categoryTotalsUnits'];
    final Object? formula = data['formulaVersion'];
    return HistoricalPerformance._(
      total.round(),
      <String, int>{
        if (rawCategories is Map)
          for (final ReCategory category in kReCategories)
            if (rawCategories[category.key] case final int units
                when units >= 0)
              category.key: units,
      },
      parseCategoryBreakdown(data['categoryExerciseBreakdown']) ?? const {},
      formula is String ? formula : null,
    );
  }

  /// Use the already-published profile details only when they agree with the
  /// recorded board. They may belong to a different formula during rollout.
  bool agreesWith(MonthlyView detail) {
    final MonthlyPerformance? month = detail.month;
    return month != null &&
        month.totalUnits == totalUnits &&
        (formulaVersion == null || formulaVersion == detail.formulaVersion) &&
        categoryTotals.entries.every(
          (entry) => month.categories[entry.key]?.totalUnits == entry.value,
        );
  }
}
