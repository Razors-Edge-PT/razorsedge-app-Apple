import 'package:fake_cloud_firestore/fake_cloud_firestore.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/e1rm.dart';
import 'package:localtest222/exercise_formula_preferences.dart';
import 'package:localtest222/periodization_model_utils.dart';

void main() {
  test('two devices share isolated exercise choices and rebuild daily winners from raw history', () async {
    final db = FakeFirebaseFirestore();
    final editor = ExerciseFormulaPreferences(firestore: db);
    final reader = ExerciseFormulaPreferences(firestore: db);
    ExerciseFormulaPreferences.shared = reader;
    addTearDown(() {
      PeriodizationModelUtils.clearHistorySnapshot();
      reader.dispose();
      editor.dispose();
      ExerciseFormulaPreferences.shared = ExerciseFormulaPreferences();
    });
    const uid = 'athlete';
    reader.watch(uid);
    expect(reader.forExercise(uid, 'bench'), E1rmFormula.goodlift);
    final raw = [{
      'date': '2026-06-01',
      'exercises': [{
        'id': 'Bench', 'name': 'Bench',
        'sets': [
          {'weight': 150, 'reps': 1, 'e1rm': 9999},
          {'weight': 100, 'reps': 12, 'rir': 2, 'e1rm': 1},
        ]
      }]
    }];
    PeriodizationModelUtils.applyHistorySnapshot(uid: uid, workouts: raw);
    Map<String, dynamic> winner() => PeriodizationModelUtils.resolveTopSetHistory(
        exerciseId: 'Bench', exerciseName: 'Bench', asOfDate: DateTime(2026, 6, 2)).single;
    expect(winner()['weight'], 150);
    final changed = reader.revision(uid);
    await Future.wait([
      editor.save(uid, 'Bench', E1rmFormula.brzycki),
      editor.save(uid, 'squat', E1rmFormula.wathen),
    ]);
    await Future<void>.delayed(Duration.zero);
    expect(reader.revision(uid), greaterThan(changed));
    expect(reader.forExercise(uid, 'Bench'), E1rmFormula.brzycki);
    expect(reader.forExercise(uid, 'squat'), E1rmFormula.wathen);
    expect(reader.forExercise('another', 'Bench'), E1rmFormula.goodlift);
    expect(winner()['weight'], 100);
    await editor.save(uid, 'Bench', E1rmFormula.goodlift);
    await Future<void>.delayed(Duration.zero);
    expect(winner()['weight'], 150);
    expect(reader.forExercise(uid, 'squat'), E1rmFormula.wathen);
    expect(officialE1rm(100, 12), lessThan(150));
  });
}
