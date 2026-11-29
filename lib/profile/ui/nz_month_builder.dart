/// Rebuilds its child when the New Zealand month changes.
///
/// No document changes at midnight on the 1st, so nothing else would. The
/// timer belongs to this widget, not to the profile's controller: it can be
/// four weeks long, and it must end with the page that shows the month. It is
/// re-armed on resume, because a timer does not run while the app is
/// suspended.
library;

import 'dart:async';

import 'package:flutter/widgets.dart';

import '../core/nz_calendar.dart';

class NzMonthBuilder extends StatefulWidget {
  const NzMonthBuilder({super.key, required this.builder, this.clock});

  final WidgetBuilder builder;

  /// For tests. Production uses the device's clock.
  final DateTime Function()? clock;

  @override
  State<NzMonthBuilder> createState() => _NzMonthBuilderState();
}

class _NzMonthBuilderState extends State<NzMonthBuilder>
    with WidgetsBindingObserver {
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _schedule();
  }

  void _schedule() {
    _timer?.cancel();
    final DateTime now = (widget.clock ?? DateTime.now)();
    _timer = Timer(nextNzMonthStart(now).difference(now), _refresh);
  }

  void _refresh() {
    if (!mounted) return;
    setState(_schedule);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) _refresh();
  }

  @override
  void dispose() {
    _timer?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => widget.builder(context);
}
