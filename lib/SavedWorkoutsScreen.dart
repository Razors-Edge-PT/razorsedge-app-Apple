import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/material.dart';
import 'package:intl/intl.dart';
import 'WorkoutSummaryScreen.dart';

/// A saved workout's name and its exercise rows, exactly as stored.
typedef SavedWorkout = ({String name, List<Map<String, dynamic>> exercises});

/// Workout documents by the day they are dated. Undated ones are left out.
Map<DateTime, List<SavedWorkout>> groupSavedWorkouts(
    Iterable<Map<String, dynamic>> docs) {
  final grouped = <DateTime, List<SavedWorkout>>{};
  for (final data in docs) {
    final raw = data['date'];
    if (raw == null) continue;
    final date = raw is Timestamp
        ? raw.toDate()
        : DateTime.tryParse('$raw') ?? DateTime.now();
    final exercises = data['exercises'];
    grouped.putIfAbsent(DateTime(date.year, date.month, date.day), () => []).add((
      name: (data['name'] ?? 'Unnamed Workout').toString(),
      exercises: exercises is List
          ? exercises.whereType<Map<String, dynamic>>().toList()
          : const [],
    ));
  }
  return grouped;
}

class SavedWorkoutsScreen extends StatefulWidget {
  const SavedWorkoutsScreen({super.key});

  @override
  _SavedWorkoutsScreenState createState() => _SavedWorkoutsScreenState();
}

class _SavedWorkoutsScreenState extends State<SavedWorkoutsScreen> {
  Map<DateTime, List<SavedWorkout>> groupedWorkouts = {};
  String _uid = '';
  bool isLoading = true;
  String errorMessage = '';

  @override
  void initState() {
    super.initState();
    _fetchWorkouts();
  }

  Future<void> _fetchWorkouts() async {
    try {
      final user = FirebaseAuth.instance.currentUser;
      if (user == null) {
        setState(() {
          errorMessage = "No user signed in.";
        });
        return;
      }

      final querySnapshot = await FirebaseFirestore.instance
          .collection('users')
          .doc(user.uid)
          .collection('workouts')
          .orderBy('date', descending: true)
          .get();

      if (!mounted) return;
      setState(() {
        _uid = user.uid;
        groupedWorkouts =
            groupSavedWorkouts(querySnapshot.docs.map((d) => d.data()));
        isLoading = false;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        errorMessage = "Failed to load workouts: $error";
        isLoading = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final sortedDates = groupedWorkouts.keys.toList()..sort((a, b) => b.compareTo(a));

    return Scaffold(
      appBar: AppBar(
        title: const Text('Saved Workouts'),
      ),
      body: isLoading
          ? const Center(child: CircularProgressIndicator())
          : errorMessage.isNotEmpty
          ? Center(child: Text(errorMessage))
          : groupedWorkouts.isEmpty
          ? const Center(child: Text('No saved workouts found.'))
          : ListView.builder(
        itemCount: sortedDates.length,
        itemBuilder: (context, index) {
          final date = sortedDates[index];
          final workoutsForDay = groupedWorkouts[date]!;

          return Card(
            margin: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
            child: ListTile(
              title: Text(
                '${DateFormat('EEE d MMM').format(date)} - Week ${_getWeekNumber(date)}',
                style: const TextStyle(fontWeight: FontWeight.bold),
              ),

              subtitle: Text(
                    () {
                  final templateNames = workoutsForDay
                      .map((w) => w.name.trim())
                      .where((name) => name.isNotEmpty && name != 'Unnamed Workout')
                      .toSet()
                      .join(', ');
                  return templateNames.isNotEmpty
                      ? templateNames
                      : DateFormat('dd-MM-yyyy').format(date);
                }(),
                style: const TextStyle(color: Colors.white70),
              ),

              trailing: const Icon(Icons.chevron_right, color: Colors.white54),
              onTap: () {
                Navigator.push(
                  context,
                  MaterialPageRoute(
                    builder: (_) => WorkoutSummaryScreen(
                      workoutName: DateFormat('EEE d MMM yyyy').format(date),
                      exercises: [
                        for (final w in workoutsForDay) ...w.exercises,
                      ],
                      uid: _uid,
                    ),
                  ),
                );
              },
            ),
          );
        },
      ),
    );
  }

  DateTime blockStartDate = DateTime(2025, 3, 10); // Replace with actual start if needed

  int _getWeekNumber(DateTime date) {
    final daysSinceBlockStart = date.difference(blockStartDate).inDays;
    return (daysSinceBlockStart / 7).floor() + 1;
  }

}

