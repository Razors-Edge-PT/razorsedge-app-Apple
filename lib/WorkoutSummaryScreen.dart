import 'e1rm.dart';
import 'exercise_formula_preferences.dart';
import 'units/exercise_unit_registry.dart';
import 'units/weight_unit.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'periodization_model_utils.dart';
import 'workout_model.dart';

/// One exercise on a saved day, with its sets exactly as recorded.
@immutable
class SummaryExercise {
  /// Null for rows saved before exercises had ids.
  final String? id;
  final String name;

  /// Tells apart cards with the same name. Null when no other card has it.
  final String? note;
  final int circuitIndex;
  final List<Map<String, dynamic>> sets;

  const SummaryExercise({
    required this.id,
    required this.name,
    required this.note,
    required this.circuitIndex,
    required this.sets,
  });
}

/// One entry per exercise in a day's saved rows, in the order first seen.
///
/// Rows are grouped by recorded id (case-folded, as everywhere else), never by
/// name, because two exercises can share a name. A row without an id is never
/// added to an exercise that has one: a single day cannot show which exercise
/// it was. It gets its own entry, with a note if another one has its name.
List<SummaryExercise> summariseExercises(List<Map<String, dynamic>> rows) {
  final byKey = <String, SummaryExercise>{};
  for (final row in rows) {
    final id = rawExerciseIdOf(row);
    final name = (row['name'] ?? 'Unnamed').toString();
    final circuit = row['circuitIndex'];
    final rawSets = row['sets'];
    final entry = byKey.putIfAbsent(
      id == null ? 'name:$name' : 'id:${id.toLowerCase()}',
      () => SummaryExercise(
        id: id,
        name: name,
        note: null,
        circuitIndex: circuit is num ? circuit.toInt() : 0,
        sets: <Map<String, dynamic>>[],
      ),
    );
    if (rawSets is List) {
      entry.sets.addAll(rawSets.whereType<Map<String, dynamic>>());
    }
  }

  final used = <String, int>{};
  for (final e in byKey.values) {
    used.update(e.name.toLowerCase(), (n) => n + 1, ifAbsent: () => 1);
  }
  return [
    for (final e in byKey.values)
      used[e.name.toLowerCase()] == 1
          ? e
          : SummaryExercise(
              id: e.id,
              name: e.name,
              note: e.id == null
                  ? 'older entry'
                  : 'ID ${e.id!.substring(0, e.id!.length < 4 ? e.id!.length : 4)}',
              circuitIndex: e.circuitIndex,
              sets: e.sets,
            ),
  ];
}

/// A saved day's exercises, to read only. Workouts are edited in WES2, which
/// changes one field at a time on the row with the matching id.
///
/// This screen must never write or look up a workout. It used to find the day
/// with ISO timestamps, which miss WES2's `yyyy-MM-dd` dates and can match the
/// next day's. Its Save, although nothing here could be edited, then stored
/// the result as another workout, without any exercise ids.
class WorkoutSummaryScreen extends StatefulWidget {
  final String workoutName;

  /// The day's saved rows, exactly as stored.
  final List<Map<String, dynamic>> exercises;

  /// The athlete whose formulas and units are used.
  final String uid;

  const WorkoutSummaryScreen({
    super.key,
    required this.workoutName,
    required this.exercises,
    required this.uid,
  });

  @override
  State<WorkoutSummaryScreen> createState() => _WorkoutSummaryScreenState();
}

class _WorkoutSummaryScreenState extends State<WorkoutSummaryScreen> {
  ExerciseWeightUnit _unitOf(SummaryExercise ex) =>
      ExerciseUnitRegistry.shared.unitsFor(widget.uid).unitFor(ex.id);

  /// The athlete's formula. A row without an id that shares its name with
  /// another exercise could be either one, so it gets the official formula.
  E1rmFormula _formulaOf(SummaryExercise ex) => ex.id == null && ex.note != null
      ? E1rmFormula.goodlift
      : PeriodizationModelUtils.formulaFor(ex.id, ex.name, uid: widget.uid);

  static double _number(Object? v) =>
      v is num ? v.toDouble() : double.tryParse('$v') ?? 0;

  late final List<SummaryExercise> _exercises =
      summariseExercises(widget.exercises);
  final Set<int> _expandedCards = {};

  @override
  void dispose() {
    ExerciseFormulaPreferences.shared.removeListener(_onUnitsChanged);
    ExerciseUnitRegistry.shared.removeListener(_onUnitsChanged);
    super.dispose();
  }

  void _onUnitsChanged() {
    if (mounted) setState(() {});
  }

  @override
  void initState() {
    super.initState();
    // Loads are shown in each exercise's unit; rebuild when a unit arrives.
    ExerciseFormulaPreferences.shared.watch(widget.uid);
    ExerciseFormulaPreferences.shared.addListener(_onUnitsChanged);
    ExerciseUnitRegistry.shared.addListener(_onUnitsChanged);
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.workoutName),
      ),
      body: ListView.builder(
        itemCount: _exercises.length,
        itemBuilder: (context, i) {
          final ex = _exercises[i];
          final isExpanded = _expandedCards.contains(i);
          final sets = ex.sets;
          final formula = _formulaOf(ex);
          double? e1rmOf(Map<String, dynamic> s) => formula.estimate(
              _number(s['weight']), _number(s['reps']), _number(s['rir']));
          Map<String, dynamic>? topSet;
          for (final s in sets) {
            final e1rm = e1rmOf(s);
            if (e1rm == null) continue;
            if (topSet == null || e1rm > e1rmOf(topSet)!) topSet = s;
          }

          return Card(
            margin: const EdgeInsets.all(8),
            child: InkWell(
              onTap: () {
                setState(() {
                  if (isExpanded) {
                    _expandedCards.remove(i);
                  } else {
                    _expandedCards.add(i);
                  }
                });
              },
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text('Circuit ${ex.circuitIndex + 1}', style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 12)),
                    const SizedBox(height: 4),
                    Text(ex.note == null ? ex.name : '${ex.name} (${ex.note})',
                        style: const TextStyle(fontSize: 16)),
                    const SizedBox(height: 10),

                    if (topSet != null)
                      Text(
                        '${formatWeightKg(_number(topSet['weight']), _unitOf(ex))} × ${topSet['reps'] ?? '0'} @ RIR ${topSet['rir'] ?? '0'}',
                        style: const TextStyle(fontSize: 13, color: Colors.white70),
                      ),

                    if (isExpanded) ...[
                      const Divider(),
                      Row(
                        mainAxisAlignment: MainAxisAlignment.spaceBetween,
                        children: const [
                          Text('Weight'), Text('Reps'), Text('RIR'), Text('E1RM'),
                        ],
                      ),
                      const SizedBox(height: 4),
                      ...sets.map((set) {
                        final weight = _number(set['weight']);
                        final reps = _number(set['reps']);
                        final rir = _number(set['rir']);
                        final e1rm = e1rmOf(set);

                        return Padding(
                          padding: const EdgeInsets.symmetric(vertical: 2),
                          child: Row(
                            mainAxisAlignment: MainAxisAlignment.spaceBetween,
                            children: [
                              Text(formatWeightKg(weight, _unitOf(ex))),
                              Text('${reps.toStringAsFixed(0)}'),
                              Text('${rir.toStringAsFixed(1)}'),
                              Text(e1rm == null ? '—' : formatWeightKg(e1rm, _unitOf(ex),
                                  withSuffix: false)),
                            ],
                          ),
                        );
                      }),
                    ],
                  ],
                ),
              ),
            ),
          );

        },
      ),
    );
  }
}
