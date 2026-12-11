import 'package:flutter/material.dart';

import '../../leaderboard/leaderboard_models.dart';
import '../../leaderboard/leaderboard_repository.dart';
import '../core/historical_performance.dart';
import '../core/monthly_performance.dart';
import '../core/nz_calendar.dart';
import '../core/re_catalog.dart';
import 'month_navigation.dart';
import 'monthly_showcase.dart';
import 'profile_theme.dart';
import 'units.dart';

class HistoricalShowcase extends StatefulWidget {
  const HistoricalShowcase({
    super.key,
    required this.uid,
    required this.mayRead,
    required this.detailsFor,
    required this.unitsFor,
    this.initialMonth,
    this.repository,
  });

  final String uid;
  final bool mayRead;
  final MonthlyView Function(String month) detailsFor;
  final WeightUnits Function(String? exerciseId) unitsFor;
  final String? initialMonth;
  final LeaderboardRepository? repository;

  @override
  State<HistoricalShowcase> createState() => _HistoricalShowcaseState();
}

class _HistoricalShowcaseState extends State<HistoricalShowcase> {
  late final _repository = widget.repository ?? LeaderboardRepository();
  late String _month = _initialMonth();
  Future<String?>? _oldest;
  Future<Map<String, dynamic>?>? _entry;

  String _initialMonth() {
    final String latest = _repository.latestHistoricalMonth;
    final String? requested = widget.initialMonth;
    return requested != null &&
            isMonthKey(requested) &&
            requested.compareTo(latest) <= 0
        ? requested
        : latest;
  }

  @override
  void initState() {
    super.initState();
    _readIfAllowed();
  }

  @override
  void didUpdateWidget(HistoricalShowcase oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.mayRead != oldWidget.mayRead || widget.uid != oldWidget.uid) {
      _entry = null;
      if (widget.uid != oldWidget.uid) _month = _initialMonth();
      _readIfAllowed();
    }
  }

  void _readIfAllowed() {
    if (!widget.mayRead) return;
    _oldest ??= _repository.fetchOldestHistoricalMonth();
    _entry = _repository.fetchHistoricalEntry(_month, widget.uid);
  }

  void _step(int offset) => setState(() {
        _month = shiftMonthKey(_month, offset);
        _readIfAllowed();
      });

  @override
  Widget build(BuildContext context) {
    final MonthlyView details = widget.detailsFor(_month);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        FutureBuilder<String?>(
          future: _oldest,
          builder: (context, bounds) => Column(
            children: [
              MonthNavigation(
                month: _month,
                onPrevious: widget.mayRead &&
                        bounds.data != null &&
                        _month.compareTo(bounds.data!) > 0
                    ? () => _step(-1)
                    : null,
                onNext: widget.mayRead &&
                        _month.compareTo(_repository.latestHistoricalMonth) < 0
                    ? () => _step(1)
                    : null,
              ),
              if (widget.mayRead && bounds.hasError)
                TextButton(
                  onPressed: () => setState(() {
                    _oldest = _repository.fetchOldestHistoricalMonth();
                  }),
                  child: const Text('Retry loading available months'),
                ),
            ],
          ),
        ),
        if (!widget.mayRead)
          _note(
              context,
              switch (details.status) {
                MonthlyStatus.denied => 'Monthly scores are private.',
                MonthlyStatus.failed => 'Monthly scores couldn’t be loaded.',
                _ => 'Checking access to monthly scores…',
              })
        else
          FutureBuilder<Map<String, dynamic>?>(
            key: ValueKey<String>(_month),
            future: _entry,
            builder: (context, snapshot) {
              if (snapshot.connectionState != ConnectionState.done) {
                return _note(context, 'Loading recorded scores…');
              }
              if (snapshot.hasError) {
                return Column(
                  children: [
                    _note(
                      context,
                      snapshot.error is HistoricalMonthPending
                          ? 'Recorded scores are awaiting month-end finalisation.'
                          : 'Recorded scores couldn’t be loaded.',
                    ),
                    TextButton(
                      onPressed: () => setState(_readIfAllowed),
                      child: const Text('Retry'),
                    ),
                  ],
                );
              }
              final record = HistoricalPerformance.fromMap(
                _month,
                widget.uid,
                snapshot.data,
              );
              if (details.month != null &&
                  (snapshot.data == null ||
                      record?.agreesWith(details) == true)) {
                return MonthlyShowcase(
                  view: details,
                  unitsFor: widget.unitsFor,
                  historical: true,
                );
              }
              if (record == null) {
                return _note(
                  context,
                  'No recorded monthly scores are available.',
                );
              }
              return _RecordedShowcase(record: record);
            },
          ),
      ],
    );
  }
}

Widget _note(BuildContext context, String text) => Padding(
      padding: const EdgeInsets.fromLTRB(
        ProfileSpacing.lg,
        0,
        ProfileSpacing.lg,
        ProfileSpacing.md,
      ),
      child: Text(text, style: ProfileText.recordDetail(context)),
    );

class _RecordedShowcase extends StatelessWidget {
  const _RecordedShowcase({required this.record});
  final HistoricalPerformance record;

  @override
  Widget build(BuildContext context) => Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: ProfileSpacing.lg),
            child: MonthlyPoints(totalUnits: record.totalUnits),
          ),
          _note(context, 'Only recorded totals and breakdowns are available.'),
          for (final ReCategory category in kReCategories)
            if (record.categoryTotals.containsKey(category.key) ||
                (record.contributions[category.key]?.isNotEmpty ?? false))
              _RecordedCategory(
                category: category,
                units: record.categoryTotals[category.key],
                exercises: record.contributions[category.key] ?? const [],
              ),
        ],
      );
}

class _RecordedCategory extends StatefulWidget {
  const _RecordedCategory({
    required this.category,
    required this.units,
    required this.exercises,
  });

  final ReCategory category;
  final int? units;
  final List<MonthlyExerciseContribution> exercises;

  @override
  State<_RecordedCategory> createState() => _RecordedCategoryState();
}

class _RecordedCategoryState extends State<_RecordedCategory> {
  int? _selected;

  @override
  Widget build(BuildContext context) {
    final selected = _selected;
    final rows = widget.exercises;
    return MonthlyCardFrame(
      category: widget.category,
      children: [
        if (rows.isNotEmpty)
          PopupMenuButton<int>(
            tooltip: 'Filter ${widget.category.displayName} by exercise',
            color: ProfilePalette.surface,
            initialValue: selected ?? -1,
            onSelected: (index) =>
                setState(() => _selected = index < 0 ? null : index),
            itemBuilder: (_) => [
              const PopupMenuItem(value: -1, child: Text(kAllExercisesLabel)),
              for (int i = 0; i < rows.length; i++)
                PopupMenuItem(value: i, child: Text(rows[i].displayName)),
            ],
            child: ConstrainedBox(
              constraints: const BoxConstraints(
                minHeight: kMinInteractiveDimension,
              ),
              child: Row(
                children: [
                  Flexible(
                    child: Text(
                      selected == null
                          ? kAllExercisesLabel
                          : rows[selected].displayName,
                      style: ProfileText.liftName(context),
                    ),
                  ),
                  const Icon(
                    Icons.keyboard_arrow_down_rounded,
                    color: ProfilePalette.action,
                  ),
                ],
              ),
            ),
          ),
        Text('TOTAL POINTS', style: ProfileText.recordLabel(context)),
        Text(
          selected != null
              ? rows[selected].pointsLabel
              : widget.units != null
                  ? formatRePointUnits(widget.units!)
                  : '—',
          style: ProfileText.recordValue(context),
        ),
        for (final row in selected == null ? rows : [rows[selected]])
          Padding(
            padding: const EdgeInsets.symmetric(vertical: ProfileSpacing.xs),
            child: Text(row.label, style: ProfileText.recordDetail(context)),
          ),
      ],
    );
  }
}
