import 'e1rm.dart';
import 'exercise_formula_preferences.dart';
import 'units/exercise_unit_registry.dart';
import 'units/weight_unit.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/material.dart';
import 'package:cloud_firestore/cloud_firestore.dart';
// Import for date formatting
// Import your exercise details screen
import 'periodization_model_utils.dart';

class WorkoutSummaryScreen extends StatefulWidget {
  final DateTime date;
  final String workoutName;
  final List<Map<String, dynamic>> exercises;


  const WorkoutSummaryScreen({
    super.key,
    required this.date,
    required this.workoutName,
    required this.exercises,
  });

  @override
  State<WorkoutSummaryScreen> createState() => _WorkoutSummaryScreenState();
}

class _WorkoutSummaryScreenState extends State<WorkoutSummaryScreen> {
  /// An exercise row's display unit (the signed-in athlete's own workout).
  ExerciseWeightUnit _unitOf(Map<String, dynamic> ex) => ExerciseUnitRegistry
      .shared
      .unitsFor(FirebaseAuth.instance.currentUser?.uid ?? '')
      .unitFor((ex['exerciseId'] ?? ex['id'])?.toString());

  E1rmFormula _formulaOf(Map<String, dynamic> ex) => PeriodizationModelUtils.formulaFor(
      (ex['exerciseId'] ?? ex['id'])?.toString(), ex['name']?.toString(),
      uid: FirebaseAuth.instance.currentUser?.uid);

  late List<Map<String, dynamic>> editableExercises;
  bool isEditable = false;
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
    ExerciseFormulaPreferences.shared.watch(FirebaseAuth.instance.currentUser?.uid);
    ExerciseFormulaPreferences.shared.addListener(_onUnitsChanged);
    ExerciseUnitRegistry.shared.addListener(_onUnitsChanged);
    editableExercises = (widget.exercises ?? []).map((e) => Map<String, dynamic>.from(e)).toList();
    loadAllWorkoutsForDay();

  }

  Future<void> loadAllWorkoutsForDay() async {
    final user = FirebaseAuth.instance.currentUser;
    if (user == null) return;

    final snapshot = await FirebaseFirestore.instance
        .collection('users')
        .doc(user.uid)
        .collection('workouts')
        .where('date', isGreaterThanOrEqualTo: DateTime(widget.date.year, widget.date.month, widget.date.day).toIso8601String())
        .where('date', isLessThan: DateTime(widget.date.year, widget.date.month, widget.date.day + 1).toIso8601String())
        .get();

    final Map<String, Map<String, dynamic>> exerciseMap = {};

    for (final doc in snapshot.docs) {
      final List<dynamic> exercises = doc['exercises'] ?? [];
      for (final e in exercises) {
        final name = e['name'] ?? 'Unnamed';
        final circuitIndex = e['circuitIndex'] ?? 0;
        final sets = List<Map<String, dynamic>>.from(e['sets'] ?? []);

        if (!exerciseMap.containsKey(name)) {
          exerciseMap[name] = {
            'name': name,
            'circuitIndex': circuitIndex,
            'sets': sets,
          };
        } else {
          // Merge sets
          final existingSets = List<Map<String, dynamic>>.from(exerciseMap[name]!['sets']);
          existingSets.addAll(sets);
          exerciseMap[name]!['sets'] = existingSets;
        }
      }
    }

    setState(() {
      editableExercises = exerciseMap.values.toList();
    });
  }


  void _toggleEdit() {
    if (!isEditable) {
      showDialog(
        context: context,
        builder: (ctx) => AlertDialog(
          title: const Text("Edit Workout"),
          content: const Text("Are you sure you want to edit this completed workout?"),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx),
              child: const Text("Cancel"),
            ),
            TextButton(
              onPressed: () {
                setState(() => isEditable = true);
                Navigator.pop(ctx);
              },
              child: const Text("Yes"),
            )
          ],
        ),
      );
    }
  }

  Future<void> _save() async {
    final user = FirebaseAuth.instance.currentUser;
    if (user == null) return;

    final workoutData = {
      'name': widget.workoutName,
      'date': widget.date.toIso8601String(),
      'userId': user.uid,
      'exercises': editableExercises,
    };

    // Save to workouts
    final workoutsRef = FirebaseFirestore.instance.collection('users').doc(user.uid).collection('workouts');
    final existing = await workoutsRef
        .where('date', isEqualTo: widget.date.toIso8601String())
        .limit(1)
        .get();

    if (existing.docs.isNotEmpty) {
      await existing.docs.first.reference.set(workoutData);
    } else {
      await workoutsRef.add(workoutData);
    }

    // Save top sets to block_data
    final blockRef = FirebaseFirestore.instance
        .collection('users')
        .doc(user.uid)
        .collection('block_planner')
        .doc('current_block');

    final blockDoc = await blockRef.get();
    if (!blockDoc.exists) return;

    final blockStart = DateTime.parse(blockDoc['blockStartDate']);
    final daysSinceStart = widget.date.difference(blockStart).inDays;
    final weekIndex = (daysSinceStart / 7).floor();
    final dayIndex = daysSinceStart % 7;

    final weekDocRef = FirebaseFirestore.instance
        .collection('users')
        .doc(user.uid)
        .collection('block_data')
        .doc('current_block')
        .collection('weeks')
        .doc('week_$weekIndex');

    await weekDocRef.set({'exists': true}, SetOptions(merge: true));
    final dayDoc = await weekDocRef.collection('days').doc('day_$dayIndex').get();
    final existingExercises = List<Map<String, dynamic>>.from(dayDoc.data()?['exercises'] ?? []);

    for (final newEx in editableExercises) {
      final matchIndex = existingExercises.indexWhere((e) => e['name'] == newEx['name']);
      if (matchIndex == -1) {
        existingExercises.add(newEx);
      } else {
        final old = existingExercises[matchIndex];
        final oldE1RM = PeriodizationModelUtils.calculateE1RM(
          old['weight'],
          old['reps']?.toDouble(),
          old['rir'], formula: _formulaOf(old),
        );

        final newE1RM = PeriodizationModelUtils.calculateE1RM(
          newEx['weight'],
          newEx['reps']?.toDouble(),
          newEx['rir'], formula: _formulaOf(newEx),
        );

        if (newE1RM > oldE1RM) {
          existingExercises[matchIndex] = newEx;
        }
      }
    }

    await weekDocRef.collection('days').doc('day_$dayIndex').set({
      'exercises': existingExercises,
    }, SetOptions(merge: true));

    ScaffoldMessenger.of(context).showSnackBar(
      const SnackBar(content: Text('Workout updated.')),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.workoutName),
        actions: [
          IconButton(
            icon: const Icon(Icons.edit),
            onPressed: _toggleEdit,
          )
        ],
      ),
      body: ListView.builder(
        itemCount: editableExercises.length,
        itemBuilder: (context, i) {
          final ex = editableExercises[i];
          final name = ex['name'] ?? 'Unnamed';
          final circuitIndex = ex['circuitIndex'] ?? 0;

          final isExpanded = _expandedCards.contains(i);
          final sets = List<Map<String, dynamic>>.from(ex['sets'] ?? []);
          final formula = _formulaOf(ex);
          final eligible = sets.where((s) => formula.estimate(
              s['weight'] ?? 0, s['reps'] ?? 0, s['rir'] ?? 0) != null);
          final topSet = eligible.isNotEmpty
              ? eligible.reduce((a, b) {
            final e1A = PeriodizationModelUtils.calculateE1RM(
              (a['weight'] ?? 0).toDouble(),
              (a['reps'] ?? 0).toDouble(),
              (a['rir'] ?? 0).toDouble(), formula: formula,
            );
            final e1B = PeriodizationModelUtils.calculateE1RM(
              (b['weight'] ?? 0).toDouble(),
              (b['reps'] ?? 0).toDouble(),
              (b['rir'] ?? 0).toDouble(), formula: formula,
            );
            return e1A >= e1B ? a : b;
          })
              : null;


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
                    Text('Circuit ${circuitIndex + 1}', style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 12)),
                    const SizedBox(height: 4),
                    Text(name, style: const TextStyle(fontSize: 16)),
                    const SizedBox(height: 10),

                    if (topSet != null)
                      Text(
                        '${formatWeightKg(((topSet['weight'] ?? 0) as num).toDouble(), _unitOf(ex))} × ${topSet['reps'] ?? '0'} @ RIR ${topSet['rir'] ?? '0'}',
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
                        final weight = (set['weight'] ?? 0).toDouble();
                        final reps = (set['reps'] ?? 0).toDouble();
                        final rir = (set['rir'] ?? 0).toDouble();
                        final e1rm = formula.estimate(weight, reps, rir);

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
      floatingActionButton: isEditable
          ? FloatingActionButton(
        onPressed: _save,
        child: const Icon(Icons.save),
      )
          : null,
    );
  }
}
