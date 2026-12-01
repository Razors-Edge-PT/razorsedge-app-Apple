import 'e1rm.dart';
import 'exercise_formula_field.dart';
import 'exercise_formula_preferences.dart';
import 'units/exercise_unit_registry.dart';
import 'units/weight_unit.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:intl/intl.dart';
import 'analytics_history_loader.dart';
import 'exercise_catalog.dart';
import 'exercise_details_screen.dart';
import 'workout_model.dart';
import 'user_context.dart';
import 'package:google_fonts/google_fonts.dart';
import 'periodization_model_utils.dart';
import 'bodyweight_load.dart';
import 'top_sets_bodyweight_metrics.dart';
import 'top_sets_weigh_ins.dart';

typedef TopSetWorkoutSelected = Future<void> Function(DateTime workoutDate);

@visibleForTesting
String formatSignedTopSetWeightKg(
  double weightKg,
  ExerciseWeightUnit unit,
) {
  final String value = formatWeightKg(weightKg, unit);
  return weightKg >= 0 ? '+$value' : value;
}

@visibleForTesting
class TopSetWorkoutTile extends StatefulWidget {
  final DateTime workoutDate;
  final Widget title;
  final Widget subtitle;
  final TopSetWorkoutSelected? onWorkoutSelected;

  const TopSetWorkoutTile({
    super.key,
    required this.workoutDate,
    required this.title,
    required this.subtitle,
    this.onWorkoutSelected,
  });

  @override
  State<TopSetWorkoutTile> createState() => _TopSetWorkoutTileState();
}

class _TopSetWorkoutTileState extends State<TopSetWorkoutTile> {
  bool _opening = false;

  Future<void> _open() async {
    final callback = widget.onWorkoutSelected;
    if (callback == null || _opening) return;
    _opening = true;
    try {
      await callback(widget.workoutDate);
    } finally {
      _opening = false;
    }
  }

  @override
  Widget build(BuildContext context) {
    return ListTile(
      key: ValueKey<String>(
        'top-set-workout-${DateFormat('yyyy-MM-dd').format(widget.workoutDate)}',
      ),
      onTap: widget.onWorkoutSelected == null ? null : _open,
      title: widget.title,
      subtitle: widget.subtitle,
      trailing: widget.onWorkoutSelected == null
          ? null
          : const Icon(Icons.chevron_right),
    );
  }
}

class TopSetsScreen extends StatefulWidget {
  final FirebaseFirestore? firestore;
  final String exerciseName;
  final String? exerciseId;
  final String? exerciseType;
  final String? athleteUid;
  final List<Workout> recentWorkouts;
  final TopSetWorkoutSelected? onWorkoutSelected;

  /// Loads the catalogue, as Analytics does. Tests replace it.
  final Future<List<CatalogExercise>> Function(String uid)? catalogLoaderForUid;

  const TopSetsScreen({
    super.key,
    this.firestore,
    this.catalogLoaderForUid,
    required this.exerciseName,
    this.exerciseId,
    this.exerciseType,
    this.athleteUid,
    required this.recentWorkouts,
    this.onWorkoutSelected,
  });

  @override
  _TopSetsScreenState createState() => _TopSetsScreenState();
}


class _TopSetsScreenState extends State<TopSetsScreen> {

  FirebaseFirestore get _db => widget.firestore ?? FirebaseFirestore.instance;

  final int _pageSize = 50;
  final ScrollController _scrollController = ScrollController();

  /// Every workout the server has sent so far, as stored.
  final List<RawWorkoutDoc> _docs = [];

  /// Older workouts saved on this device, shown while the server can't be
  /// reached. Any of them may be missing, so [_lastDoc] never moves past them
  /// and they never end the history. The server's next page replaces them.
  List<RawWorkoutDoc> _savedDocs = const [];

  /// [_workouts] comes from these.
  List<RawWorkoutDoc> get _allDocs => [..._docs, ..._savedDocs];
  List<Workout> _workouts = [];             // only this exercise's rows
  DocumentSnapshot? _lastDoc;               // pagination anchor
  bool _isInitialLoading = true;
  bool _isLoadingMore = false;
  bool _hasMore = true;

  /// The last page failed, or came from this device and not the server.
  /// Retrying continues from [_lastDoc].
  bool _pageFailed = false;

  late WeighInHistory _weighIns;
  bool _loadingWeighIns = false;
  bool _weighInsFailed = false;

  bool _catalogueRequested = false;
  Map<String, String>? _catalogNameById;
  Set<String> _customIds = const <String>{};

  /// Increases when the screen changes athlete or exercise. A load that
  /// started under an earlier number must not change anything.
  int _session = 0;

  /// The temporary formula for this screen. It lives in this State only, so
  /// closing the screen drops it and reopening starts from the saved formula.
  E1rmFormula? _analysisFormula;
  E1rmFormula get _formula => _analysisFormula ??
      PeriodizationModelUtils.formulaFor(widget.exerciseId, widget.exerciseName, uid: userId);
  String _sortOption = 'date';

  @visibleForTesting
  String get sortOption => _sortOption;
  int? _selectedRepTarget;

  /// Fixed for each session, so one athlete's results never mix with another's.
  late String userId;

  /// This exercise's display unit; top sets stay canonical kilograms.
  ExerciseWeightUnit get _unit =>
      ExerciseUnitRegistry.shared.unitsFor(userId).unitFor(widget.exerciseId);

  /// Rebuilds [_workouts] from [_docs] with only this exercise's rows, using
  /// the same matching as Analytics. A new page can change which name-only
  /// rows belong to it, so every row is checked again.
  void _selectRows() {
    final List<RawWorkoutDoc> docs = _allDocs;
    final target = exerciseHistoryTarget(
      resolveExerciseSelection(
        deriveExerciseHistoryOptions(
          docs: docs,
          catalogNameById: _catalogNameById,
          customIds: _customIds,
        ),
        id: widget.exerciseId,
        name: widget.exerciseName,
      ),
      id: widget.exerciseId,
      name: widget.exerciseName,
    );
    _workouts = [
      for (final doc in docs)
        Workout(name: 'Workout', date: doc.date, exercises: [
          for (final row in doc.exercises)
            if (row['sets'] is List &&
                exerciseEntryMatches(
                  rawExerciseIdOf(row),
                  row['name']?.toString(),
                  targetId: target.id,
                  targetName: target.name,
                  targetLegacyNames: target.legacyNames,
                  targetMemberIds: target.memberIds,
                ))
              Exercise.fromFirestore({
                ...row,
                'sets': (row['sets'] as List)
                    .whereType<Map<String, dynamic>>()
                    .toList(),
              }),
        ]),
    ];
  }

  bool get _isBodyweightExercise =>
      PeriodizationModelUtils.isBodyweightExercise(
        id: widget.exerciseId,
        name: widget.exerciseName,
        type: widget.exerciseType,
      );

  void _onUnitsChanged() {
    if (mounted) setState(() {});
  }

  @override
  void initState() {
    super.initState();
    // Loads are shown in each exercise's unit; rebuild when a unit arrives.
    ExerciseFormulaPreferences.shared.addListener(_sortWorkouts);
    ExerciseUnitRegistry.shared.addListener(_onUnitsChanged);
    _scrollController.addListener(_onScroll);
    _start();
  }

  @override
  void didUpdateWidget(TopSetsScreen old) {
    super.didUpdateWidget(old);
    if (old.athleteUid == widget.athleteUid &&
        old.exerciseId == widget.exerciseId &&
        old.exerciseName == widget.exerciseName &&
        old.firestore == widget.firestore) {
      return;
    }
    _analysisFormula = null;
    _weighIns.close();
    _start();
  }

  /// Starts again for the current athlete and exercise.
  void _start() {
    _session++;
    userId =
        widget.athleteUid ?? UserContext.of(context, listen: false).currentUid;
    _docs.clear();
    _savedDocs = const [];
    _workouts = [];
    _lastDoc = null;
    _pageLoad = null;
    _isInitialLoading = true;
    _isLoadingMore = false;
    _hasMore = true;
    _pageFailed = false;
    _weighIns = WeighInHistory(
        _db.collection('users').doc(userId).collection('weights'));
    _loadingWeighIns = false;
    _weighInsFailed = false;
    _catalogueRequested = false;
    _catalogNameById = null;
    _customIds = const <String>{};
    ExerciseFormulaPreferences.shared.watch(userId);
    // ignore: discarded_futures
    _continueLoading();
  }

  /// Best effort, as in Analytics: if it fails, stored names are used. Loaded
  /// only when it could change which rows match, because it reads every
  /// exercise.
  Future<void> _loadCatalogueIfNeeded() async {
    if (_catalogueRequested || !historyNeedsCatalogue(_allDocs)) return;
    _catalogueRequested = true;
    final int session = _session;
    try {
      final catalog = await (widget.catalogLoaderForUid?.call(userId) ??
          ExerciseCatalog.loadCombinedExercisesForUser(userId));
      if (!mounted || session != _session) return;
      _catalogNameById = {for (final c in catalog) c.id: c.name};
      _customIds = {
        for (final c in catalog)
          if (c.source == ExerciseSource.custom) c.id.toLowerCase()
      };
      _selectRows();
      _sortWorkouts();
    } catch (e) {
      debugPrint('⚠️ [TopSets] catalogue load failed: $e');
    }
  }

  /// Loads the weigh-ins needed for every workout loaded so far.
  Future<void> _loadWeighIns() async {
    if (_loadingWeighIns || _weighInsFailed || _weighInsKnown) return;
    final int session = _session;
    setState(() => _loadingWeighIns = true);
    bool failed = false;
    try {
      // Another page may add older workouts while this loads.
      while (mounted && session == _session && !_weighInsKnown) {
        await _weighIns.loadBackTo(_oldestWorkout!);
      }
    } catch (e) {
      debugPrint('⚠️ [TopSets] weigh-ins failed: $e');
      failed = true;
    }
    if (!mounted || session != _session) return;
    _loadingWeighIns = false;
    _weighInsFailed = failed;
    _sortWorkouts();
  }

  DateTime? get _oldestWorkout {
    DateTime? oldest;
    for (final w in _workouts) {
      if (w.exercises.isEmpty) continue;
      if (oldest == null || w.date.isBefore(oldest)) oldest = w.date;
    }
    return oldest;
  }

  /// Whether every workout shown has all the weigh-ins it could need.
  bool get _weighInsKnown {
    if (!_isBodyweightExercise) return true;
    final DateTime? oldest = _oldestWorkout;
    return oldest == null || _weighIns.on(oldest).known;
  }

  @override
  void dispose() {
    _weighIns.close();
    ExerciseFormulaPreferences.shared.removeListener(_sortWorkouts);
    ExerciseUnitRegistry.shared.removeListener(_onUnitsChanged);
    _scrollController.removeListener(_onScroll);
    _scrollController.dispose();
    super.dispose();
  }


  Future<void>? _pageLoad;

  /// Loads the next page, or joins the load already running.
  Future<void> _loadMoreWorkouts() {
    final Future<void>? running = _pageLoad;
    if (running != null) return running;
    late final Future<void> load;
    load = _loadNextPage().whenComplete(() {
      if (identical(_pageLoad, load)) _pageLoad = null;
    });
    return _pageLoad = load;
  }

  /// "Sort by Top E1RM" ranks every workout, so it needs every page, even when
  /// none of the first ones include this exercise. Stops if the sort changes,
  /// a page fails, the athlete or exercise changes, or the screen closes.
  /// Until the last page arrives, [_missingMessage] says the ranking is
  /// partial.
  Future<void> _loadEveryPageForE1rmSort() async {
    final int session = _session;
    while (mounted &&
        session == _session &&
        _sortOption == 'e1rm' &&
        _hasMore) {
      await _loadMoreWorkouts();
      if (session != _session || _pageFailed) return;
    }
  }

  /// Loads the next page, then the others if the E1RM ranking needs them.
  Future<void> _continueLoading() async {
    await _loadMoreWorkouts();
    if (!_pageFailed) await _loadEveryPageForE1rmSort();
  }

  /// Tries again from where loading stopped. Nothing is loaded twice.
  void _retry() {
    _weighInsFailed = false;
    // ignore: discarded_futures
    _loadWeighIns();
    // ignore: discarded_futures
    if (_pageFailed) _continueLoading();
  }

  Future<void> _loadNextPage() async {
    if (!_hasMore) return;
    final int session = _session;

    setState(() {
      _isLoadingMore = true;
      _pageFailed = false;
    });

    try {
      Query<Map<String, dynamic>> query = _db
          .collection('users')
          .doc(userId) // 👈 selected user, not logged-in
          .collection('workouts')
          .orderBy('date', descending: true);
      if (_lastDoc != null) query = query.startAfterDocument(_lastDoc!);
      final page = await query.limit(_pageSize).get();

      if (!mounted || session != _session) return;
      List<RawWorkoutDoc> raw(QuerySnapshot<Map<String, dynamic>> result) =>
          result.docs
              .map((d) => rawWorkoutDocOf(d.id, d.data()))
              .whereType<RawWorkoutDoc>()
              .toList();
      final docs = page.docs;
      if (page.metadata.isFromCache) {
        // A full page means that this device may have more.
        final saved = docs.length < _pageSize
            ? page
            : await query.get(const GetOptions(source: Source.cache));
        if (!mounted || session != _session) return;
        _savedDocs = raw(saved);
        _pageFailed = true;
      } else {
        _docs.addAll(raw(page));
        _savedDocs = const [];
        _lastDoc = docs.isNotEmpty ? docs.last : _lastDoc;
        _hasMore = docs.length == _pageSize;
      }
      _isInitialLoading = false;
      _isLoadingMore = false;
      _selectRows();
      _sortWorkouts();
      // ignore: discarded_futures
      _loadCatalogueIfNeeded();
      print('📊 [TopSets] Loaded +${docs.length}. Total=${_allDocs.length}');
    } catch (e) {
      if (!mounted || session != _session) return;
      print('❌ [TopSets] Error loading workouts: $e');
      setState(() {
        _isInitialLoading = false;
        _isLoadingMore = false;
        _pageFailed = true;
      });
    }
  }

  /// What is still missing, or null when everything shown is final. An E1RM
  /// ranking is never final until every workout, and every weigh-in it needs,
  /// has loaded.
  String? get _missingMessage {
    final bool ranking = _sortOption == 'e1rm';
    final String prefix = ranking ? 'Partial ranking: ' : '';
    if (_pageFailed) return '${prefix}some workouts could not be loaded.';
    if (_weighInsFailed && !_weighInsKnown) {
      return '${prefix}some weigh-ins could not be loaded.';
    }
    if (ranking && _hasMore) return '${prefix}still loading older workouts…';
    if (ranking && !_weighInsKnown) return '${prefix}still loading weigh-ins…';
    return null;
  }

  void _sortWorkouts() {
    setState(() {
      if (_sortOption == 'date') {
        _workouts.sort((a, b) => b.date.compareTo(a.date));
      } else if (_sortOption == 'e1rm') {
        // Each workout's best set is worked out once, not in every comparison.
        // Equal workouts are ordered newest first.
        if (_isBodyweightExercise) {
          TopSetBodyweightMetrics? topMetrics(Workout w) {
            final double? bw = _weighIns.on(w.date).kg;
            TopSetBodyweightMetrics? best;
            for (final s in w.exercises.expand((e) => e.sets)) {
              if (_selectedRepTarget != null && s.reps != _selectedRepTarget) continue;
              if (!_formula.supports(s.reps ?? 0, s.rir ?? 0)) continue;
              final metrics = topSetBodyweightMetrics(s, bw, formula: _formula);
              if (best == null || bodyweightTopSetBeats(metrics, best)) {
                best = metrics;
              }
            }
            return best;
          }
          final best = Map<Workout, TopSetBodyweightMetrics?>.identity()
            ..addEntries(_workouts.map((w) => MapEntry(w, topMetrics(w))));
          _workouts.sort((a, b) {
            final am = best[a];
            final bm = best[b];
            if (am != null && bm != null) {
              if (bodyweightTopSetBeats(am, bm)) return -1;
              if (bodyweightTopSetBeats(bm, am)) return 1;
            } else if (am != null || bm != null) {
              return am == null ? 1 : -1;
            }
            return b.date.compareTo(a.date);
          });
        } else {
          double topE1rm(Workout w) => w.exercises
              .expand((e) => e.sets)
              .where((s) => _selectedRepTarget == null || s.reps == _selectedRepTarget)
              .map((s) => calculateE1RM(s.weight ?? 0, (s.reps ?? 0).toDouble(), s.rir ?? 0))
              .fold(0.0, (p, c) => c > p ? c : p);
          final best = Map<Workout, double>.identity()
            ..addEntries(_workouts.map((w) => MapEntry(w, topE1rm(w))));
          _workouts.sort((a, b) {
            final int byE1rm = best[b]!.compareTo(best[a]!);
            return byE1rm != 0 ? byE1rm : b.date.compareTo(a.date);
          });
        }
      }
    });
    // The catalogue may only now have shown that this is a bodyweight exercise.
    // ignore: discarded_futures
    _loadWeighIns();
  }


// Trigger load-more when near the end of the list
  void _onScroll() {
    // Saved workouts are all shown already. Only Retry or "Load more" asks again.
    if (!_hasMore || _isLoadingMore || _savedDocs.isNotEmpty) return;
    if (!_scrollController.hasClients) return;

    final threshold = 200.0; // px from bottom to trigger pagination
    final position = _scrollController.position;
    if (position.maxScrollExtent - position.pixels <= threshold) {
      _continueLoading();
    }
  }


  double calculateE1RM(double weight, double reps, double rir) {
    return _formula.estimate(weight, reps, rir) ?? 0;
  }





  void _showFilterDialog(BuildContext context) {
    TextEditingController repTargetController = TextEditingController();
    repTargetController.text = _selectedRepTarget?.toString() ?? '';

    showDialog(
      context: context,
      builder: (BuildContext context) {
        return AlertDialog(
          title: const Text("Filter by Rep Target"),
          content: TextField(
            controller: repTargetController,
            keyboardType: TextInputType.number,
            decoration: const InputDecoration(
              labelText: "Enter Rep Target",
              border: OutlineInputBorder(),
            ),
            onChanged: (input) {
              int? manualInput = int.tryParse(input);
              if (manualInput != null && manualInput > 0) {
                setState(() {
                  _selectedRepTarget = manualInput;
                  _sortWorkouts();
                });
              }
            },
          ),
          actions: [
            TextButton(
              onPressed: () {
                setState(() {
                  _selectedRepTarget = null;
                  _sortWorkouts();
                });
                Navigator.pop(context);
              },
              child: const Text("Clear"),
            ),
            ElevatedButton(
              onPressed: () {
                Navigator.pop(context);
              },
              child: const Text("Apply"),
            ),
          ],
        );
      },
    );
  }

  @override
  Widget build(BuildContext context) {

    return Scaffold(
      appBar: AppBar(
        title: Text('${widget.exerciseName} '),
      ),
      body: Column(
        children: [
          Padding(padding: const EdgeInsets.symmetric(horizontal: 16),
            child: ExerciseFormulaField(uid: userId, exerciseId: widget.exerciseId,
              selection: _formula, analysis: true, onSelected: (f) {
                _analysisFormula = f;
                _sortWorkouts();
              })),

          Padding(
            padding: const EdgeInsets.all(8.0),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                SizedBox(width: 18), // Add spacing to move Sort closer to Filter
                Text(
                  'Top Sets by E1RM',
                  style: GoogleFonts.monda(
                    fontSize: 19, fontWeight: FontWeight.bold,
                    color: Colors.white,
                    // fontWeight: FontWeight.w700, // optional
                  ),
                ),
                SizedBox(width: 2), // Add spacing to move Sort closer to Filter

                PopupMenuButton<String>(
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(12.0), // Rounded edges for the dropdown
                  ),
                  onSelected: (String value) {
                    _sortOption = value;
                    _sortWorkouts();
                    // ignore: discarded_futures
                    _loadEveryPageForE1rmSort();
                  },
                  itemBuilder: (BuildContext context) => [
                    const PopupMenuItem(value: 'date', child: Text('Sort by Date')),
                    const PopupMenuItem(value: 'e1rm', child: Text('Sort by Top E1RM')),
                  ],
                  child: ElevatedButton(
                    onPressed: null,
                    style: ElevatedButton.styleFrom(
                      backgroundColor: Theme.of(context).colorScheme.secondary, // Sort button color
                      disabledBackgroundColor: Theme.of(context).colorScheme.secondary,
                      disabledForegroundColor: Theme.of(context).colorScheme.secondary,
                      elevation: 0,
                    ),
                    child: const Text("Sort", style: TextStyle(color: Colors.white)),
                  ),
                ),
                ElevatedButton(
                  onPressed: () => _showFilterDialog(context),
                  style: ElevatedButton.styleFrom(
                    backgroundColor:  Theme.of(context).colorScheme.secondary,// Filter button color
                  ),
                  child: const Text("Filters", style: TextStyle(color: Colors.white)),
                ),
              ],
            ),
          ),
          if (!_isInitialLoading && _missingMessage != null)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: Row(
                children: [
                  Expanded(child: Text(_missingMessage!)),
                  if (_pageFailed || _weighInsFailed)
                    TextButton(onPressed: _retry, child: const Text('Retry')),
                ],
              ),
            ),
          Expanded(
            child: _isInitialLoading
                ? const Center(child: CircularProgressIndicator())
                : _workouts.isEmpty && !_hasMore
                ? const Center(child: Text("No previous workouts found."))
                : ListView.builder(
              controller: _scrollController,
              itemCount: _workouts.length + 1, // +1 for footer
              itemBuilder: (context, index) {
                // Footer row for load more / spinner / end
                if (index == _workouts.length) {
                  if (_isLoadingMore) {
                    return const Padding(
                      padding: EdgeInsets.symmetric(vertical: 16),
                      child: Center(child: CircularProgressIndicator()),
                    );
                  }
                  if (_hasMore) {
                    return Padding(
                      padding: const EdgeInsets.symmetric(vertical: 8),
                      child: Center(
                        child: TextButton(
                          onPressed: _continueLoading,
                          child: const Text('Load more'),
                        ),
                      ),
                    );
                  }
                  return const SizedBox(height: 16); // end spacer
                }

                final workout = _workouts[index];

                final isBw = _isBodyweightExercise;
                // Bodyweight exercises: WES2 stores the added load, the legacy
                // screen stored the total (bodyweight_load.dart). Each set is
                // read at the bodyweight recorded on or before this day and
                // ranked on its added-load E1RM. Bodyweight itself is never
                // presented or ranked as if it were external load.
                final weighIn = isBw
                    ? _weighIns.on(workout.date)
                    : (kg: null, known: true);
                final double? dayBw = weighIn.kg;
                // 🔎 Only consider sets for the selected exercise
                SetDetails? topSet;
                TopSetBodyweightMetrics? topBodyweightMetrics;
                double highestE1RM = 0.0;
                String? topExerciseName;

                for (var exercise in workout.exercises) {
                  for (var set in exercise.sets) {
                    if (_selectedRepTarget != null && set.reps != _selectedRepTarget) {
                      continue;
                    }
                    final weight = set.weight ?? 0.0;
                    final reps = (set.reps ?? 0).toDouble();
                    final rir  = set.rir ?? 0.0;
                    final e1rm = calculateE1RM(weight, reps, rir);

                    if (!_formula.supports(reps, rir) || (!isBw && e1rm <= 0)) continue;
                    if (isBw) {
                      final metrics = topSetBodyweightMetrics(set, dayBw, formula: _formula);
                      if (topBodyweightMetrics == null ||
                          bodyweightTopSetBeats(
                            metrics,
                            topBodyweightMetrics,
                          )) {
                        topSet = set;
                        topBodyweightMetrics = metrics;
                        topExerciseName = exercise.name;
                      }
                      continue;
                    }

                    // Same canonical rule the progression history index uses,
                    // so the visible Top Set and the sample progression treats
                    // as that date's history can never be different sets.
                    if (topSet == null ||
                        PeriodizationModelUtils.beatsTopSet(
                          formula: _formula,
                          candidateWeight: weight,
                          candidateReps: reps,
                          candidateRir: rir,
                          incumbentWeight: topSet.weight ?? 0.0,
                          incumbentReps: (topSet.reps ?? 0).toDouble(),
                          incumbentRir: topSet.rir ?? 0.0,
                        )) {
                      highestE1RM = e1rm;
                      topSet = set;
                      topExerciseName = exercise.name;
                    }
                  }
                }

                if (topSet == null) return const SizedBox.shrink();
                final highlight = _selectedRepTarget != null && topSet!.reps == _selectedRepTarget;

                final String weightLabel;
                final String e1rmLabel;
                if (isBw) {
                  final metrics = topBodyweightMetrics!;
                  final NormalizedLoad load = metrics.load;
                  final double? added = load.addedKg;
                  final double? total = load.totalKg;
                  weightLabel = added != null
                      ? formatSignedTopSetWeightKg(added, _unit)
                      : '${formatWeightKg(total ?? 0.0, _unit)} total';
                  if (metrics.addedE1rmKg != null) {
                    e1rmLabel = formatSignedTopSetWeightKg(
                      metrics.addedE1rmKg!,
                      _unit,
                    );
                  } else {
                    e1rmLabel = weighIn.known
                        ? '— (BW not recorded)'
                        : '— (BW not loaded)';
                  }
                } else {
                  weightLabel = formatWeightKg(topSet!.weight ?? 0.0, _unit);
                  e1rmLabel = formatWeightKg(highestE1RM, _unit);
                }

                return Card(
                  margin: const EdgeInsets.symmetric(vertical: 6, horizontal: 12),
                  shape: highlight
                      ? RoundedRectangleBorder(
                    side: const BorderSide(color: Colors.blue, width: 2.0),
                    borderRadius: BorderRadius.circular(8.0),
                  )
                      : null,
                  child: TopSetWorkoutTile(
                    workoutDate: workout.date,
                    onWorkoutSelected: widget.onWorkoutSelected,
                    title: Text(
                      '$topExerciseName - ${DateFormat('dd-MM-yyyy').format(workout.date)}',
                      style: const TextStyle(fontWeight: FontWeight.bold),
                    ),
                    subtitle: RichText(
                      text: TextSpan(
                        style: DefaultTextStyle.of(context).style,
                        children: [
                          TextSpan(
                            text: weightLabel,
                            style: TextStyle(
                              fontWeight: FontWeight.bold,
                              color: Theme.of(context).colorScheme.tertiary,
                            ),
                          ),
                          TextSpan(
                            text: ' x ',
                            style: TextStyle(
                              color: Theme.of(context).colorScheme.tertiary,
                            ),
                          ),
                          TextSpan(
                            text: '${topSet!.reps}',
                            style: TextStyle(
                              fontWeight: FontWeight.bold,
                              color: Theme.of(context).colorScheme.tertiary,
                            ),
                          ),
                          TextSpan(
                            text: ', RIR: ',
                            style: TextStyle(
                              color: Theme.of(context).colorScheme.tertiary,
                            ),
                          ),
                          TextSpan(
                            text: '${topSet!.rir}',
                            style: TextStyle(
                              fontWeight: FontWeight.bold,
                              color: Theme.of(context).colorScheme.tertiary,
                            ),
                          ),
                          TextSpan(
                            text: ' | E1RM: ',
                            style: TextStyle(
                              color: Theme.of(context).colorScheme.tertiary,
                            ),
                          ),
                          TextSpan(
                            text: e1rmLabel,
                            style: TextStyle(
                              fontWeight: FontWeight.bold,
                              color: Theme.of(context).colorScheme.tertiary,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                );
              },
            ),
          )

        ],
      ),

    );
  }
}
