import 'package:flutter/material.dart';

import 'e1rm.dart';
import 'exercise_formula_preferences.dart';

/// Shown where a choice saves immediately, outside the page's own Save.
const String kFormulaSavedNowNote =
    'Used in every block. Saved as soon as you choose.';

/// Shown where the choice waits for the page's own Save.
const String kFormulaEveryBlockNote = 'Used in every block.';

/// Shown where the choice is only for looking at results.
const String kFormulaAnalysisNote =
    'For this screen only. Your saved formula stays the same.';

/// Shown while the server has not yet received the saved choice.
const String kFormulaQueuedNote =
    'Saved on this device. It will sync when you are online.';

/// The E1RM formula picker.
///
/// * With [onSelected], it only reports the choice. Analysis screens use this
///   for their temporary formula ([analysis]), and the WES2 cog uses it to
///   wait for its own Save.
/// * Without it, choosing saves the athlete's formula immediately.
class ExerciseFormulaField extends StatelessWidget {
  const ExerciseFormulaField({
    super.key,
    required this.uid,
    required this.exerciseId,
    this.exerciseName,
    this.selection,
    this.onSelected,
    this.analysis = false,
  });

  final String? uid;
  final String? exerciseId;

  /// Only used to say which change was refused.
  final String? exerciseName;
  final E1rmFormula? selection;
  final ValueChanged<E1rmFormula>? onSelected;
  final bool analysis;

  bool get _canSave =>
      (uid ?? '').isNotEmpty && (exerciseId ?? '').trim().isNotEmpty;

  String get _note {
    if (analysis) return kFormulaAnalysisNote;
    // Only for the saved choice, not one still waiting for the page's Save.
    if (selection == null &&
        ExerciseFormulaPreferences.shared.isQueued(uid, exerciseId)) {
      return kFormulaQueuedNote;
    }
    return onSelected == null ? kFormulaSavedNowNote : kFormulaEveryBlockNote;
  }

  Future<void> _choose(BuildContext context, E1rmFormula value) async {
    if (onSelected != null) {
      onSelected!(value);
      return;
    }
    try {
      // A change that is only queued shows [kFormulaQueuedNote] until it is
      // sent. If it is refused after that, FormulaSyncScope says so.
      await ExerciseFormulaPreferences.shared
          .save(uid!, exerciseId!, value, exerciseName: exerciseName);
    } catch (_) {
      if (!context.mounted) return;
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          const SnackBar(content: Text('Could not save the E1RM formula.')));
    }
  }

  @override
  Widget build(BuildContext context) {
    final ExerciseFormulaPreferences prefs = ExerciseFormulaPreferences.shared;
    prefs.watch(uid);
    return ListenableBuilder(
      listenable: Listenable.merge(<Listenable>[prefs, prefs.syncChanges]),
      builder: (BuildContext context, _) {
        final E1rmFormula selected =
            selection ?? prefs.forExercise(uid, exerciseId);
        return InputDecorator(
          decoration: InputDecoration(
            labelText: 'E1RM Formula',
            helperText: _note,
            helperMaxLines: 3,
          ),
          child: DropdownButtonHideUnderline(
            child: DropdownButton<E1rmFormula>(
              isDense: true,
              isExpanded: true,
              value: selected,
              items: <DropdownMenuItem<E1rmFormula>>[
                for (final E1rmFormula f in E1rmFormula.values)
                  DropdownMenuItem<E1rmFormula>(
                    value: f,
                    child: Text(!analysis && f == E1rmFormula.goodlift
                        ? 'GoodLift (Default)'
                        : f.label),
                  ),
              ],
              onChanged: onSelected == null && !_canSave
                  ? null
                  : (E1rmFormula? value) {
                      // ignore: discarded_futures
                      if (value != null) _choose(context, value);
                    },
            ),
          ),
        );
      },
    );
  }
}
