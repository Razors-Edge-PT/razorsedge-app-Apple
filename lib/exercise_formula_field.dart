import 'package:flutter/material.dart';

import 'e1rm.dart';
import 'exercise_formula_preferences.dart';

class ExerciseFormulaField extends StatelessWidget {
  const ExerciseFormulaField({super.key, required this.uid, required this.exerciseId,
    this.selection, this.onSelected, this.analysis = false});
  final String? uid;
  final String? exerciseId;
  final E1rmFormula? selection;
  final ValueChanged<E1rmFormula>? onSelected;
  final bool analysis;

  @override
  Widget build(BuildContext context) {
    final prefs = ExerciseFormulaPreferences.shared;
    prefs.watch(uid);
    return ListenableBuilder(listenable: prefs, builder: (context, _) {
      final selected = selection ?? prefs.forExercise(uid, exerciseId);
      return InputDecorator(
        decoration: const InputDecoration(labelText: 'E1RM Formula'),
        child: DropdownButtonHideUnderline(child: DropdownButton<E1rmFormula>(
          isDense: true, isExpanded: true, value: selected,
          items: [for (final f in E1rmFormula.values)
            DropdownMenuItem(value: f, child: Text(!analysis && f == E1rmFormula.goodlift
                ? 'GoodLift (Default)' : f.label))],
          onChanged: (value) async {
            if (value == null) return;
            if (onSelected != null) {
              onSelected!(value);
            } else if (uid != null && exerciseId != null) {
              try {
                await prefs.save(uid!, exerciseId!, value);
              } catch (_) {
                if (context.mounted) ScaffoldMessenger.of(context).showSnackBar(
                  const SnackBar(content: Text('Could not save the E1RM formula.')));
              }
            }
          },
        )),
      );
    });
  }
}
