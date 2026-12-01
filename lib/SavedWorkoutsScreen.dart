import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/material.dart';
import 'package:intl/intl.dart';
import 'WorkoutSummaryScreen.dart';
import 'saved_record_match.dart';
import 'top_sets_weigh_ins.dart';

/// One saved workout document, with its exercise rows exactly as stored.
///
/// [match] is null for the record that WES2 and scoring use for its day, and
/// for one whose day isn't known. For any other, it says how it compares.
typedef SavedWorkout = ({
  String id,
  String name,
  RecordMatch? match,
  List<Map<String, dynamic>> exercises,
});

/// Every saved workout document, each still separate. Two records for one day
/// may be copies, so they must never be added together as one day's training.
///
/// On each day, its own record comes first. The undated ones are those whose
/// day isn't known. They are never shown as today's.
({Map<DateTime, List<SavedWorkout>> byDay, List<SavedWorkout> undated})
    groupSavedWorkouts(
        Iterable<({String id, Map<String, dynamic> data})> docs) {
  final records = [
    for (final d in docs)
      (
        id: d.id,
        data: d.data,
        day: recordDayKey(
            d.id,
            switch (d.data['date']) {
              final Timestamp t => t.toDate(),
              final Object? other => other,
            }),
      ),
  ]..sort((a, b) {
      if (isDayRecord(a.id) != isDayRecord(b.id)) {
        return isDayRecord(a.id) ? -1 : 1;
      }
      return a.id.compareTo(b.id);
    });
  final matches = matchRecords(records
      .map((r) => (id: r.id, day: r.day, exercises: r.data['exercises'])));

  final byDay = <DateTime, List<SavedWorkout>>{};
  final undated = <SavedWorkout>[];
  for (final r in records) {
    final exercises = r.data['exercises'];
    final List<SavedWorkout> list = r.day == null
        ? undated
        : byDay.putIfAbsent(DateTime.parse(r.day!), () => []);
    list.add((
      id: r.id,
      name: (r.data['name'] ?? 'Unnamed Workout').toString(),
      match: matches[r.id],
      exercises: exercises is List
          ? exercises.whereType<Map<String, dynamic>>().toList()
          : const [],
    ));
  }
  return (byDay: byDay, undated: undated);
}

/// What a record with this [match] is, or null for a day's own record. It never
/// says that a record can be deleted, because a match can't prove that.
String? savedWorkoutNote(RecordMatch? match) => switch (match) {
      null => null,
      RecordMatch.exact =>
        'A copy: another record has the same sets. Not extra training.',
      RecordMatch.ambiguous =>
        'Possibly a copy: another record has the same sets, but some exercises '
            'can only be matched by name.',
      RecordMatch.wrongDay =>
        'Possibly on the wrong day: the day before or after has the same sets.',
      RecordMatch.similar =>
        'Some of its sets are in another record, but the two are different.',
      RecordMatch.unique =>
        'An extra record. None of its sets are in the records around it.',
    };

const String _undatedNote = 'The date of this record could not be read.';

class SavedWorkoutsScreen extends StatefulWidget {
  const SavedWorkoutsScreen({
    super.key,
    @visibleForTesting this.firestore,
    @visibleForTesting this.uid,
  });

  /// Tests use these. The app uses the signed-in user's own workouts.
  final FirebaseFirestore? firestore;
  final String? uid;

  @override
  _SavedWorkoutsScreenState createState() => _SavedWorkoutsScreenState();
}

class _SavedWorkoutsScreenState extends State<SavedWorkoutsScreen> {
  Map<DateTime, List<SavedWorkout>> groupedWorkouts = {};
  List<SavedWorkout> undatedWorkouts = [];
  String _uid = '';

  /// Only read when a bodyweight exercise is opened.
  WeighInHistory? _weighIns;
  bool isLoading = true;
  String errorMessage = '';

  @override
  void initState() {
    super.initState();
    _fetchWorkouts();
  }

  @override
  void dispose() {
    _weighIns?.close();
    super.dispose();
  }

  /// The bodyweight recorded on or before [date], or null when none was or it
  /// can't be confirmed. It is never guessed.
  Future<double?> _bodyweightOn(DateTime date) async {
    final WeighInHistory? weighIns = _weighIns;
    if (weighIns == null) return null;
    try {
      await weighIns.loadBackTo(date);
    } catch (e) {
      debugPrint('Weigh-ins could not be loaded: $e');
    }
    final answer = weighIns.on(date);
    return answer.known ? answer.kg : null;
  }

  Future<void> _fetchWorkouts() async {
    try {
      final uid = widget.uid ?? FirebaseAuth.instance.currentUser?.uid;
      if (uid == null) {
        setState(() {
          errorMessage = "No user signed in.";
        });
        return;
      }

      final user =
          (widget.firestore ?? FirebaseFirestore.instance)
              .collection('users')
              .doc(uid);
      // Ordering by date would leave out records that have none.
      final querySnapshot = await user.collection('workouts').get();

      if (!mounted) return;
      final grouped = groupSavedWorkouts(
          querySnapshot.docs.map((d) => (id: d.id, data: d.data())));
      setState(() {
        _uid = uid;
        _weighIns = WeighInHistory(user.collection('weights'));
        groupedWorkouts = grouped.byDay;
        undatedWorkouts = grouped.undated;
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

  /// Opens one record by itself.
  void _open(SavedWorkout workout, DateTime? date) {
    Navigator.push(
      context,
      MaterialPageRoute(
        builder: (_) => WorkoutSummaryScreen(
          workoutName: date == null
              ? 'Unknown date'
              : DateFormat('EEE d MMM yyyy').format(date),
          note: date == null ? _undatedNote : savedWorkoutNote(workout.match),
          exercises: workout.exercises,
          uid: _uid,
          bodyweight: () async => date == null ? null : _bodyweightOn(date),
        ),
      ),
    );
  }

  /// A record that isn't the first one listed for its day. Part of its id is
  /// shown, because several can look the same.
  Widget _extraTile(SavedWorkout workout, DateTime? date) {
    final String id = workout.id.length <= 6
        ? workout.id
        : workout.id.substring(0, 6);
    return ListTile(
      key: ValueKey<String>('saved-workout-${workout.id}'),
      dense: true,
      title: Text('${date == null ? 'Record' : 'Another record'} ($id)'),
      subtitle: Text(
        (date == null ? null : savedWorkoutNote(workout.match)) ??
            (date == null ? _undatedNote : ''),
        style: const TextStyle(color: Colors.white70),
      ),
      trailing: const Icon(Icons.chevron_right, color: Colors.white54),
      onTap: () => _open(workout, date),
    );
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
          : groupedWorkouts.isEmpty && undatedWorkouts.isEmpty
          ? const Center(child: Text('No saved workouts found.'))
          : ListView.builder(
        itemCount: sortedDates.length + (undatedWorkouts.isEmpty ? 0 : 1),
        itemBuilder: (context, index) {
          if (index == sortedDates.length) {
            return Card(
              margin: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
              child: Column(
                children: [
                  const ListTile(
                    title: Text('Unknown date',
                        style: TextStyle(fontWeight: FontWeight.bold)),
                  ),
                  for (final w in undatedWorkouts) _extraTile(w, null),
                ],
              ),
            );
          }
          final date = sortedDates[index];
          final workoutsForDay = groupedWorkouts[date]!;
          final first = workoutsForDay.first;
          final note = savedWorkoutNote(first.match);

          return Card(
            margin: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
            child: Column(children: [ListTile(
              key: ValueKey<String>('saved-workout-${first.id}'),
              title: Text(
                '${DateFormat('EEE d MMM').format(date)} - Week ${_getWeekNumber(date)}',
                style: const TextStyle(fontWeight: FontWeight.bold),
              ),

              subtitle: Text(
                    () {
                  final name = first.name.trim();
                  final title = name.isNotEmpty && name != 'Unnamed Workout'
                      ? name
                      : DateFormat('dd-MM-yyyy').format(date);
                  return note == null ? title : '$title\n$note';
                }(),
                style: const TextStyle(color: Colors.white70),
              ),

              trailing: const Icon(Icons.chevron_right, color: Colors.white54),
              onTap: () => _open(first, date),
            ),
              for (final w in workoutsForDay.skip(1)) _extraTile(w, date),
            ]),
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

