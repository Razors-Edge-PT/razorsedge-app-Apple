import 'dart:async';

import 'package:flutter/material.dart';

import 'exercise_formula_preferences.dart';

/// Says when the server has refused a formula change after its screen had
/// moved on: for example, one made offline by a coach who has since lost
/// access. The app would otherwise just go back to the old choice.
///
/// It sits inside the membership gate with PushReadyScope (main.dart), so
/// someone is signed in and there is a screen to show it on. It follows up
/// changes from before a restart, and keeps a notice until the app is open.
class FormulaSyncScope extends StatefulWidget {
  const FormulaSyncScope({super.key, required this.child});

  final Widget child;

  @override
  State<FormulaSyncScope> createState() => _FormulaSyncScopeState();
}

class _FormulaSyncScopeState extends State<FormulaSyncScope>
    with WidgetsBindingObserver {
  final ExerciseFormulaPreferences _prefs = ExerciseFormulaPreferences.shared;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _prefs.syncChanges.addListener(_schedule);
    unawaited(_prefs.resume());
    _schedule();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _prefs.syncChanges.removeListener(_schedule);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) _schedule();
  }

  /// After this frame: a change can be announced while one is being built.
  void _schedule() {
    WidgetsBinding.instance.addPostFrameCallback((_) => _show());
    WidgetsBinding.instance.ensureVisualUpdate();
  }

  void _show() {
    if (!mounted) return;
    final AppLifecycleState? state = WidgetsBinding.instance.lifecycleState;
    if (state != null && state != AppLifecycleState.resumed) return;
    final ScaffoldMessengerState? messenger =
        ScaffoldMessenger.maybeOf(context);
    if (messenger == null) return;
    final FormulaChange? refused = _prefs.takeRefusal();
    if (refused == null) return;
    messenger.showSnackBar(SnackBar(
      content: Text(refused.refusalMessage),
      duration: const Duration(seconds: 10),
    ));
    // Taking one announces a change, so any others follow.
  }

  @override
  Widget build(BuildContext context) => widget.child;
}
