/// THIS MONTH: what the athlete has been credited with on the monthly
/// leaderboard, category by category, down to the winning set of each date.
///
/// Everything shown is the server's (core/monthly_performance.dart). Choosing
/// an exercise only filters that card; the month's total above the cards never
/// changes. Choices and expanded histories are presentation state, one per
/// card, never stored.
///
/// Loads and E1RMs are in the OWNER's unit for each exercise, as on the
/// lifetime cards. A bodyweight-loaded lift shows its added load by the same
/// rule as there (record_presentation.dart), and the E1RM its points were
/// scored from, which includes bodyweight — the card says so. A detail that
/// was never recorded is "—", and a month that is not known is never zero.
library;

import 'package:flutter/material.dart';
import 'package:intl/intl.dart';

import '../../leaderboard/leaderboard_models.dart'
    show describeMonthKey, formatRePointUnits;
import '../core/monthly_performance.dart';
import '../core/re_catalog.dart';
import 'profile_theme.dart';
import 'record_presentation.dart';
import 'units.dart';

const String kAllExercisesLabel = 'All exercises';

const String kMonthlyBodyweightNote =
    'Bodyweight lifts: weight is the added load, and E1RM includes '
    'bodyweight, as scored.';

/// What is shown instead of scores, or null when there are scores (or a
/// confirmed empty month) to show.
String? monthlyStatusMessage(MonthlyStatus status) => switch (status) {
      MonthlyStatus.loading => 'Loading this month\'s scores…',
      MonthlyStatus.waiting =>
        'Checking for this month\'s scores. This needs a connection.',
      MonthlyStatus.denied =>
        'Monthly scores are private. You don\'t have access to this '
            'athlete\'s.',
      MonthlyStatus.failed =>
        'This month\'s scores couldn\'t be loaded. Check your connection, '
            'then reopen this profile.',
      MonthlyStatus.notReady => 'Monthly scores aren\'t available yet. They '
          'appear once logged training has been scored.',
      MonthlyStatus.stale => 'This month\'s scores haven\'t been updated yet. '
          'Please check back later.',
      MonthlyStatus.empty || MonthlyStatus.ready => null,
    };

/// "27 Nov" for a `YYYY-MM-DD` key; the key itself if malformed.
String _dayMonth(String dateKey) {
  final DateTime? date = DateTime.tryParse(dateKey);
  return date == null ? dateKey : DateFormat('d MMM').format(date);
}

class MonthlyShowcase extends StatelessWidget {
  const MonthlyShowcase({
    super.key,
    required this.view,
    required this.unitsFor,
    this.historical = false,
  });

  final MonthlyView view;
  final bool historical;

  /// How the profile's owner has chosen to see an exercise's loads.
  final WeightUnits Function(String? exerciseId) unitsFor;

  @override
  Widget build(BuildContext context) {
    final MonthlyPerformance? month = view.month;
    final String? message = monthlyStatusMessage(view.status);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.fromLTRB(
            ProfileSpacing.lg,
            0,
            ProfileSpacing.lg,
            ProfileSpacing.md,
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              Wrap(
                alignment: WrapAlignment.spaceBetween,
                crossAxisAlignment: WrapCrossAlignment.center,
                spacing: ProfileSpacing.md,
                runSpacing: ProfileSpacing.xs,
                children: <Widget>[
                  if (!historical)
                    Text(
                      describeMonthKey(view.periodKey),
                      style: ProfileText.liftName(context),
                    ),
                  if (month != null)
                    MonthlyPoints(totalUnits: month.totalUnits),
                ],
              ),
              if (message != null)
                _note(context, message)
              else ...<Widget>[
                if (view.isSavedCopy)
                  _note(
                      context,
                      'Saved copy. It may be missing recent training until '
                      'you\'re back online.'),
                if (view.status == MonthlyStatus.empty)
                  _note(
                    context,
                    historical
                        ? 'No scored lifts were recorded for this month.'
                        : 'No scored lifts yet this month.',
                  ),
                if (month!.isPartial)
                  _note(
                      context,
                      'Some set details were not recorded and are shown as —. '
                      'Points are complete.'),
              ],
            ],
          ),
        ),
        if (month != null)
          for (final ReCategory category in kReCategories)
            MonthlyCategoryCard(
              key: ValueKey<String>('monthly-category-${category.key}'),
              category: category,
              scores: month.categories[category.key]!,
              unitsFor: unitsFor,
            ),
      ],
    );
  }

  Widget _note(BuildContext context, String text) => Padding(
        padding: const EdgeInsets.only(top: ProfileSpacing.xs),
        child: Text(text, style: ProfileText.recordDetail(context)),
      );
}

class MonthlyPoints extends StatelessWidget {
  const MonthlyPoints({super.key, required this.totalUnits});

  final int totalUnits;

  @override
  Widget build(BuildContext context) => Wrap(
        crossAxisAlignment: WrapCrossAlignment.center,
        spacing: ProfileSpacing.sm,
        children: <Widget>[
          Text('RE POINTS', style: ProfileText.recordLabel(context)),
          Text(
            formatRePointUnits(totalUnits),
            key: const ValueKey<String>('monthly-total'),
            style: ProfileText.recordValue(context),
          ),
        ],
      );
}

/// Card frame shared by the detailed and recorded-category views.
class MonthlyCardFrame extends StatelessWidget {
  const MonthlyCardFrame({
    super.key,
    required this.category,
    required this.children,
  });

  final ReCategory category;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => Container(
        margin: const EdgeInsets.fromLTRB(
          ProfileSpacing.lg,
          0,
          ProfileSpacing.lg,
          ProfileSpacing.sm,
        ),
        padding: const EdgeInsets.fromLTRB(
          ProfileSpacing.md,
          ProfileSpacing.md,
          ProfileSpacing.md,
          ProfileSpacing.xs,
        ),
        decoration: BoxDecoration(
          color: ProfilePalette.surface,
          borderRadius: BorderRadius.circular(ProfileSpacing.radius),
          border: Border.all(color: ProfilePalette.outline),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: <Widget>[
            Text(
              category.displayName.toUpperCase(),
              style: ProfileText.recordLabel(context),
            ),
            ...children,
          ],
        ),
      );
}

/// One category. Stateful only for the viewer's filter and expansion.
class MonthlyCategoryCard extends StatefulWidget {
  const MonthlyCategoryCard({
    super.key,
    required this.category,
    required this.scores,
    required this.unitsFor,
  });

  final ReCategory category;

  /// The whole category's credited scores.
  final MonthlyScores scores;
  final WeightUnits Function(String? exerciseId) unitsFor;

  @override
  State<MonthlyCategoryCard> createState() => _MonthlyCategoryCardState();
}

class _MonthlyCategoryCardState extends State<MonthlyCategoryCard> {
  /// Null is [kAllExercisesLabel].
  String? _exerciseId;
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final String key = widget.category.key;
    final MonthlyScores shown = widget.scores.forExercise(_exerciseId);
    final MonthlyScore? best = shown.best;

    return MonthlyCardFrame(
      category: widget.category,
      children: <Widget>[
        _ExerciseFilter(
          key: ValueKey<String>('monthly-exercise-picker-$key'),
          category: widget.category,
          scores: widget.scores,
          selected: _exerciseId,
          onSelected: (String? id) => setState(() => _exerciseId = id),
        ),
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Expanded(
              child: _Figure(
                key: ValueKey<String>('monthly-points-$key'),
                label: 'TOTAL POINTS',
                value: formatRePointUnits(shown.totalUnits),
              ),
            ),
            const SizedBox(width: ProfileSpacing.md),
            Expanded(
              child: _Figure(
                key: ValueKey<String>('monthly-best-$key'),
                label: 'HIGHEST SCORE',
                value:
                    best == null ? '—' : formatRePointUnits(best.pointsUnits),
                detail: best == null
                    ? null
                    : '${best.displayName} · ${_dayMonth(best.dateKey)}',
              ),
            ),
          ],
        ),
        Semantics(
          button: true,
          expanded: _expanded,
          child: InkWell(
            key: ValueKey<String>('monthly-history-toggle-$key'),
            onTap: () => setState(() => _expanded = !_expanded),
            child: ConstrainedBox(
              constraints: const BoxConstraints(
                minHeight: kMinInteractiveDimension,
              ),
              child: Row(
                children: <Widget>[
                  Expanded(
                    child: Text(
                      'Scoring history (${shown.history.length})',
                      style: ProfileText.button(context)
                          .copyWith(color: ProfilePalette.action),
                    ),
                  ),
                  Icon(
                    _expanded
                        ? Icons.keyboard_arrow_up_rounded
                        : Icons.keyboard_arrow_down_rounded,
                    size: 22,
                    color: ProfilePalette.action,
                  ),
                ],
              ),
            ),
          ),
        ),
        if (_expanded)
          _History(
            key: ValueKey<String>('monthly-history-$key'),
            scores: shown,
            unitsFor: widget.unitsFor,
          ),
      ],
    );
  }
}

/// The category's exercises, in catalogue order, after "All exercises".
class _ExerciseFilter extends StatelessWidget {
  const _ExerciseFilter({
    super.key,
    required this.category,
    required this.scores,
    required this.selected,
    required this.onSelected,
  });

  final ReCategory category;
  final MonthlyScores scores;
  final String? selected;
  final ValueChanged<String?> onSelected;

  /// A menu cannot return null for a choice (null means dismissed).
  static const String _all = 'all';

  PopupMenuItem<String> _option(
      BuildContext context, String? exerciseId, String name) {
    final int units = scores.forExercise(exerciseId).totalUnits;
    return PopupMenuItem<String>(
      key: ValueKey<String>('monthly-option-${exerciseId ?? _all}'),
      value: exerciseId ?? _all,
      child: Row(
        children: <Widget>[
          Expanded(
            child: Text(
              name,
              style: ProfileText.recordDetail(context).copyWith(
                color: ProfilePalette.textPrimary,
                fontWeight:
                    exerciseId == selected ? FontWeight.w700 : FontWeight.w400,
              ),
            ),
          ),
          const SizedBox(width: ProfileSpacing.sm),
          Text(
            units == 0 ? 'No scores' : '${formatRePointUnits(units)} pts',
            style: ProfileText.caption(context),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final String name = selected == null
        ? kAllExercisesLabel
        : reExerciseById(selected)?.displayName ?? kAllExercisesLabel;
    return PopupMenuButton<String>(
      tooltip: 'Filter ${category.displayName} by exercise',
      color: ProfilePalette.surface,
      initialValue: selected ?? _all,
      onSelected: (String id) => onSelected(id == _all ? null : id),
      itemBuilder: (BuildContext context) => <PopupMenuEntry<String>>[
        _option(context, null, kAllExercisesLabel),
        for (final ReExercise e in reExercisesOfCategory(category.key))
          _option(context, e.exerciseId, e.displayName),
      ],
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: kMinInteractiveDimension),
        child: Row(
          children: <Widget>[
            Flexible(
              child: Text(name, style: ProfileText.liftName(context)),
            ),
            const SizedBox(width: ProfileSpacing.xs),
            const Icon(
              Icons.keyboard_arrow_down_rounded,
              size: 22,
              color: ProfilePalette.action,
              semanticLabel: 'Choose exercise',
            ),
          ],
        ),
      ),
    );
  }
}

/// A labelled points figure, with an optional line saying where it came from.
class _Figure extends StatelessWidget {
  const _Figure({
    super.key,
    required this.label,
    required this.value,
    this.detail,
  });

  final String label;
  final String value;
  final String? detail;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        _OneLine(label, ProfileText.recordLabel(context)),
        const SizedBox(height: ProfileSpacing.xs),
        _OneLine(value, ProfileText.recordValue(context)),
        if (detail != null) Text(detail!, style: ProfileText.caption(context)),
      ],
    );
  }
}

/// Text that shrinks to the width it has instead of wrapping or overflowing.
class _OneLine extends StatelessWidget {
  const _OneLine(this.text, this.style,
      {this.alignment = Alignment.centerLeft});

  final String text;
  final TextStyle style;
  final Alignment alignment;

  @override
  Widget build(BuildContext context) => Align(
        alignment: alignment,
        heightFactor: 1,
        child: FittedBox(
          fit: BoxFit.scaleDown,
          alignment: alignment,
          child: Text(text, style: style, maxLines: 1, softWrap: false),
        ),
      );
}

class _History extends StatelessWidget {
  const _History({super.key, required this.scores, required this.unitsFor});

  final MonthlyScores scores;
  final WeightUnits Function(String? exerciseId) unitsFor;

  static const List<String> _labels = <String>[
    'Weight',
    'Reps',
    'E1RM',
    'BW',
    'Points',
  ];

  /// One line of the five columns, evenly spaced at any width. [spoken] gives
  /// each value its column's name for a screen reader.
  ///
  /// The longer values fill a narrow phone's columns at the normal text size,
  /// so a larger one could only enlarge the short values beside them. This
  /// line's scaling is capped to keep its values alike.
  Widget _columns(List<String> cells, TextStyle style, {bool spoken = false}) =>
      MediaQuery.withClampedTextScaling(
        maxScaleFactor: 1.15,
        child: Row(
          children: <Widget>[
            for (int i = 0; i < _labels.length; i++)
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 2),
                  child: Semantics(
                    label: spoken ? '${_labels[i]} ${cells[i]}' : null,
                    excludeSemantics: spoken,
                    child:
                        _OneLine(cells[i], style, alignment: Alignment.center),
                  ),
                ),
              ),
          ],
        ),
      );

  List<String> _cells(MonthlyScore s) {
    final WeightUnits units = unitsFor(s.exerciseId);
    String orDash(double? kg) => kg == null ? '—' : units.format(kg);
    return <String>[
      // The added load of a bodyweight-loaded lift; the load of any other.
      presentShowcaseRecord(record: s.record, isE1rm: false, units: units)
          .value,
      '${s.record.reps}',
      orDash(s.e1rmKg),
      orDash(s.bodyweightKg),
      formatRePointUnits(s.pointsUnits),
    ];
  }

  @override
  Widget build(BuildContext context) {
    if (scores.history.isEmpty) {
      return Padding(
        padding: const EdgeInsets.only(bottom: ProfileSpacing.sm),
        child: Text(
          'No credited scores this month.',
          style: ProfileText.recordDetail(context)
              .copyWith(color: ProfilePalette.textMuted),
        ),
      );
    }
    final TextStyle title = ProfileText.recordDetail(context)
        .copyWith(color: ProfilePalette.textPrimary);
    final TextStyle values = ProfileText.recordDetail(context);
    // At a large text size the name wraps, rather than being shrunk back down.
    final bool wrapTitle = MediaQuery.textScalerOf(context).scale(10) > 13;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        ExcludeSemantics(
          child: _columns(_labels, ProfileText.caption(context)),
        ),
        for (final MonthlyScore s in scores.history)
          Container(
            key: ValueKey<String>('monthly-score-${s.dateKey}'),
            padding: const EdgeInsets.symmetric(vertical: 6),
            decoration: const BoxDecoration(
              border: Border(top: BorderSide(color: ProfilePalette.outline)),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                if (wrapTitle)
                  Text('${_dayMonth(s.dateKey)} · ${s.displayName}',
                      style: title)
                else
                  _OneLine(
                      '${_dayMonth(s.dateKey)} · ${s.displayName}', title),
                const SizedBox(height: 2),
                _columns(_cells(s), values, spoken: true),
              ],
            ),
          ),
        if (scores.history.any((MonthlyScore s) => s.bodyweightLoaded))
          Padding(
            padding:
                const EdgeInsets.symmetric(vertical: ProfileSpacing.sm),
            child: Text(kMonthlyBodyweightNote,
                style: ProfileText.caption(context)),
          ),
      ],
    );
  }
}
