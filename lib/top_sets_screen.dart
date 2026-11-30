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
import 'workout_model.dart';
import 'user_context.dart';
import 'package:google_fonts/google_fonts.dart';
import 'periodization_model_utils.dart';
import 'bodyweight_load.dart';
import 'top_sets_bodyweight_metrics.dart';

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

  const TopSetsScreen({
    super.key,
    this.firestore,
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

  List<Workout> _workouts = [];             // replaces using widget.recentWorkouts
  DocumentSnapshot? _lastDoc;               // pagination anchor
  bool _isInitialLoading = true;
  bool _isLoadingMore = false;
  bool _hasMore = true;

  /// The temporary formula for this screen. It lives in this State only, so
  /// closing the screen drops it and reopening starts from the saved formula.
  E1rmFormula? _analysisFormula;
  E1rmFormula get _formula => _analysisFormula ??
      PeriodizationModelUtils.formulaFor(widget.exerciseId, widget.exerciseName, uid: userId);
  String _sortOption = 'date';
  int? _selectedRepTarget;

  String get userId =>
      widget.athleteUid ?? UserContext.of(context, listen: false).currentUid;

  /// This exercise's display unit; top sets stay canonical kilograms.
  ExerciseWeightUnit get _unit =>
      ExerciseUnitRegistry.shared.unitsFor(userId).unitFor(widget.exerciseId);

  bool _matchesExercise(Exercise exercise) {
    final String targetId = widget.exerciseId?.trim() ?? '';
    final String rowId = exercise.id?.trim() ?? '';
    if (targetId.isNotEmpty && rowId.isNotEmpty) return targetId == rowId;
    return exercise.name == widget.exerciseName;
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
    ExerciseFormulaPreferences.shared.watch(userId);
    ExerciseFormulaPreferences.shared.addListener(_sortWorkouts);
    ExerciseUnitRegistry.shared.addListener(_onUnitsChanged);
    _loadInitialWorkouts();
    _scrollController.addListener(_onScroll);
    final uid = userId;
    _primeBwHistory(uid).then((_) {
      if (mounted) _sortWorkouts();
    });
  }

  Future<void> _primeBwHistory(String uid) async {
    try {
      final snap = await _db
          .collection('users')
          .doc(uid)
          .collection('weights')
          .orderBy('timestamp', descending: true)
          .limit(1000)
          .get();
      final entries = <Map<String, dynamic>>[];
      for (final d in snap.docs) {
        final data = d.data();
        final double? bw = (data['weight'] as num?)?.toDouble();
        final rawTimestamp = data['timestamp'];
        final unit = ((data['unit'] as String?) ?? 'kg').trim().toLowerCase();
        if (bw != null &&
            bw > 0 &&
            unit == 'kg' &&
            rawTimestamp is Timestamp) {
          entries.add({
            'date': rawTimestamp.toDate(),
            'weight': bw,
            'unit': 'kg',
            'tod': data['tod'],
            'id': d.id,
          });
        }
      }
      // A successful empty read clears a previously cached history for this
      // athlete; stale bodyweight must never be used to invent an E1RM.
      PeriodizationModelUtils.setBodyweightHistory(uid: uid, entries: entries);
    } catch (e) {
      debugPrint('⚠️ [TopSets] BW history load failed: $e');
    }
  }

  @override
  void dispose() {
    ExerciseFormulaPreferences.shared.removeListener(_sortWorkouts);
    ExerciseUnitRegistry.shared.removeListener(_onUnitsChanged);
    _scrollController.removeListener(_onScroll);
    _scrollController.dispose();
    super.dispose();
  }


  Future<void> _loadInitialWorkouts() async {
    setState(() => _isInitialLoading = true);


    try {
      final snap = await _db
          .collection('users')
          .doc(userId) // 👈 selected user, not logged-in
          .collection('workouts')
          .orderBy('date', descending: true)
          .limit(_pageSize)
          .get();

      if (!mounted) return;
      final docs = snap.docs;
      setState(() {
        _workouts = docs.map((d) => Workout.fromFirestore(d)).toList();
        _lastDoc = docs.isNotEmpty ? docs.last : null;
        _hasMore = docs.length == _pageSize;
        _isInitialLoading = false;
      });

      _sortWorkouts();
      // The sort may have been chosen while the first page was loading.
      // ignore: discarded_futures
      _loadEveryPageForE1rmSort();
      print('📊 [TopSets] (uid=$userId) Loaded initial ${_workouts.length} workouts.');
    } catch (e) {
      if (!mounted) return;
      print('❌ [TopSets] Error loading initial workouts for uid=$userId: $e');
      setState(() => _isInitialLoading = false);
    }
  }


  Future<void>? _pageLoad;

  /// Loads the next page, or joins the load already running.
  Future<void> _loadMoreWorkouts() =>
      _pageLoad ??= _loadNextPage().whenComplete(() => _pageLoad = null);

  /// "Sort by Top E1RM" ranks every workout, so it needs every page, even when
  /// none of the first ones include this exercise. Stops if the sort changes,
  /// a page fails or the screen closes.
  Future<void> _loadEveryPageForE1rmSort() async {
    while (mounted && _sortOption == 'e1rm' && _hasMore && _lastDoc != null) {
      final DocumentSnapshot? before = _lastDoc;
      await _loadMoreWorkouts();
      if (identical(before, _lastDoc)) break;
    }
  }

  Future<void> _loadNextPage() async {
    if (!_hasMore || _lastDoc == null) return;

    setState(() => _isLoadingMore = true);

    try {
      final snap = await _db
          .collection('users')
          .doc(userId) // 👈 selected user, not logged-in
          .collection('workouts')
          .orderBy('date', descending: true)
          .startAfterDocument(_lastDoc!)
          .limit(_pageSize)
          .get();

      if (!mounted) return;
      final docs = snap.docs;
      setState(() {
        _workouts.addAll(docs.map((d) => Workout.fromFirestore(d)));
        _lastDoc = docs.isNotEmpty ? docs.last : _lastDoc;
        _hasMore = docs.length == _pageSize;
        _isLoadingMore = false;
      });

      _sortWorkouts();
      print('📊 [TopSets] (uid=$userId) Loaded +${docs.length} more. Total=${_workouts.length}');
    } catch (e) {
      if (!mounted) return;
      print('❌ [TopSets] Error loading more workouts for uid=$userId: $e');
      setState(() => _isLoadingMore = false);
    }
  }


  void _sortWorkouts() {
    setState(() {
      if (_sortOption == 'date') {
        _workouts.sort((a, b) => b.date.compareTo(a.date));
      } else if (_sortOption == 'e1rm') {
        final isBw = _isBodyweightExercise;
        if (isBw) {
          TopSetBodyweightMetrics? topMetrics(Workout w) {
            final double? bw = PeriodizationModelUtils
                .recordedBodyweightKgOnOrBefore(uid: userId, asOf: w.date);
            TopSetBodyweightMetrics? best;
            for (final ex in w.exercises) {
              if (!_matchesExercise(ex)) continue;
              for (final s in ex.sets) {
                if (_selectedRepTarget != null && s.reps != _selectedRepTarget) continue;
                if (!_formula.supports(s.reps ?? 0, s.rir ?? 0)) continue;
                final metrics = topSetBodyweightMetrics(s, bw, formula: _formula);
                if (best == null || bodyweightTopSetBeats(metrics, best)) {
                  best = metrics;
                }
              }
            }
            return best;
          }
          _workouts.sort((a, b) {
            final am = topMetrics(a);
            final bm = topMetrics(b);
            if (am == null) return bm == null ? 0 : 1;
            if (bm == null) return -1;
            if (bodyweightTopSetBeats(am, bm)) return -1;
            if (bodyweightTopSetBeats(bm, am)) return 1;
            return 0;
          });
        } else {
          double topE1rm(Workout w) => w.exercises
              .where(_matchesExercise)
              .expand((e) => e.sets)
              .where((s) => _selectedRepTarget == null || s.reps == _selectedRepTarget)
              .map((s) => calculateE1RM(s.weight ?? 0, (s.reps ?? 0).toDouble(), s.rir ?? 0))
              .fold(0.0, (p, c) => c > p ? c : p);
          _workouts.sort((a, b) => topE1rm(b).compareTo(topE1rm(a)));
        }
      }
    });
  }


// Trigger load-more when near the end of the list
  void _onScroll() {
    if (!_hasMore || _isLoadingMore) return;
    if (!_scrollController.hasClients) return;

    final threshold = 200.0; // px from bottom to trigger pagination
    final position = _scrollController.position;
    if (position.maxScrollExtent - position.pixels <= threshold) {
      _loadMoreWorkouts();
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
          Expanded(
            child: _isInitialLoading
                ? const Center(child: CircularProgressIndicator())
                : _workouts.isEmpty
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
                          onPressed: _loadMoreWorkouts,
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
                final double? dayBw = isBw
                    ? PeriodizationModelUtils.recordedBodyweightKgOnOrBefore(
                        uid: userId, asOf: workout.date)
                    : null;
                // 🔎 Only consider sets for the selected exercise
                SetDetails? topSet;
                TopSetBodyweightMetrics? topBodyweightMetrics;
                double highestE1RM = 0.0;
                String? topExerciseName;

                for (var exercise in workout.exercises) {
                  if (!_matchesExercise(exercise)) continue;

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
                    e1rmLabel = '— (BW not recorded)';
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
