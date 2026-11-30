import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/e1rm.dart';
import 'package:localtest222/exercise_formula_preferences.dart';
import 'package:localtest222/periodization_model_utils.dart';

/// Every exercise uses [formula], as if the athlete had chosen it for each.
class FixedFormula extends ExerciseFormulaPreferences {
  FixedFormula(this.formula);

  final E1rmFormula formula;

  @override
  E1rmFormula forExercise(String? uid, String? id) => formula;

  /// Differs from every other formula's, so a history index built under one
  /// is rebuilt under the next.
  @override
  int revision(String? uid) => 1000 + formula.index;

  @override
  void watch(String? uid) {}
}

/// Uses [formula] for every test in the current group (or file), then restores
/// the app's own preferences and drops any index built with it.
///
/// Brzycki is the curve the app used up to 25 total reps before GoodLift. A
/// test of a training RULE whose worked example was made with it keeps every
/// assertion by choosing it. What the app does by DEFAULT is tested with
/// GoodLift.
void useFormulaForTests(E1rmFormula formula) {
  late ExerciseFormulaPreferences previous;
  setUp(() {
    previous = ExerciseFormulaPreferences.shared;
    ExerciseFormulaPreferences.shared = FixedFormula(formula);
  });
  tearDown(() {
    ExerciseFormulaPreferences.shared = previous;
    PeriodizationModelUtils.clearHistorySnapshot();
  });
}
