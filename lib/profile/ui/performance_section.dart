/// Profile performance tabs and the selected section.
library;

import 'package:flutter/material.dart';

import 'profile_theme.dart';

enum PerformanceTab {
  lifetime('LIFETIME BESTS'),
  thisMonth('THIS MONTH'),
  previousMonths('PREVIOUS MONTHS');

  const PerformanceTab(this.label);

  final String label;
}

class PerformanceSection extends StatefulWidget {
  const PerformanceSection({
    super.key,
    required this.lifetime,
    required this.monthly,
    this.previousMonths,
    this.initialTab = PerformanceTab.lifetime,
  });

  final Widget lifetime;
  final Widget monthly;
  final Widget? previousMonths;
  final PerformanceTab initialTab;

  @override
  State<PerformanceSection> createState() => _PerformanceSectionState();
}

class _PerformanceSectionState extends State<PerformanceSection> {
  late PerformanceTab _selected = widget.initialTab;
  late bool _historyOpened = _selected == PerformanceTab.previousMonths;

  void _select(PerformanceTab tab) => setState(() {
        _selected = tab;
        if (tab == PerformanceTab.previousMonths) _historyOpened = true;
      });

  Widget _section(PerformanceTab tab, Widget child) =>
      Visibility(visible: _selected == tab, maintainState: true, child: child);

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.fromLTRB(
            ProfileSpacing.lg,
            0,
            ProfileSpacing.lg,
            ProfileSpacing.md,
          ),
          child: Row(
            children: <Widget>[
              for (final PerformanceTab tab in PerformanceTab.values)
                if (tab != PerformanceTab.previousMonths ||
                    widget.previousMonths != null)
                  Expanded(
                    child: _TabHeading(
                      key: ValueKey<String>('performance-tab-${tab.name}'),
                      label: tab.label,
                      selected: tab == _selected,
                      onTap: () => _select(tab),
                    ),
                  ),
            ],
          ),
        ),
        _section(PerformanceTab.lifetime, widget.lifetime),
        _section(PerformanceTab.thisMonth, widget.monthly),
        if (_historyOpened && widget.previousMonths != null)
          _section(PerformanceTab.previousMonths, widget.previousMonths!),
      ],
    );
  }
}

class _TabHeading extends StatelessWidget {
  const _TabHeading({
    super.key,
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Semantics(
      button: true,
      selected: selected,
      child: InkWell(
        onTap: onTap,
        child: Container(
          constraints:
              const BoxConstraints(minHeight: kMinInteractiveDimension),
          alignment: Alignment.center,
          padding: const EdgeInsets.symmetric(horizontal: ProfileSpacing.xs),
          decoration: BoxDecoration(
            border: Border(
              bottom: BorderSide(
                color:
                    selected ? ProfilePalette.action : ProfilePalette.outline,
                width: 2,
              ),
            ),
          ),
          child: FittedBox(
            fit: BoxFit.scaleDown,
            child: Text(
              label,
              style: ProfileText.sectionTitle(context).copyWith(
                color: selected
                    ? ProfilePalette.textPrimary
                    : ProfilePalette.textSecondary,
              ),
            ),
          ),
        ),
      ),
    );
  }
}
