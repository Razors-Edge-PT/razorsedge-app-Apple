/// LIFETIME BESTS | THIS MONTH — the two headings above the achievements, and
/// whichever section is selected.
///
/// LIFETIME BESTS is selected whenever a profile is opened: the selection is
/// presentation state, held here and never stored. The other section keeps its
/// own state (chosen exercises, expanded histories) but takes up no space, so
/// the gallery always follows directly beneath the one being shown.
library;

import 'package:flutter/material.dart';

import 'profile_theme.dart';

enum PerformanceTab {
  lifetime('LIFETIME BESTS'),
  thisMonth('THIS MONTH');

  const PerformanceTab(this.label);

  final String label;
}

class PerformanceSection extends StatefulWidget {
  const PerformanceSection({
    super.key,
    required this.lifetime,
    required this.monthly,
  });

  final Widget lifetime;
  final Widget monthly;

  @override
  State<PerformanceSection> createState() => _PerformanceSectionState();
}

class _PerformanceSectionState extends State<PerformanceSection> {
  PerformanceTab _selected = PerformanceTab.lifetime;

  Widget _section(PerformanceTab tab, Widget child) => Visibility(
        visible: _selected == tab,
        maintainState: true,
        child: child,
      );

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
                Expanded(
                  child: _TabHeading(
                    key: ValueKey<String>('performance-tab-${tab.name}'),
                    label: tab.label,
                    selected: tab == _selected,
                    onTap: () => setState(() => _selected = tab),
                  ),
                ),
            ],
          ),
        ),
        _section(PerformanceTab.lifetime, widget.lifetime),
        _section(PerformanceTab.thisMonth, widget.monthly),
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
          // One line at any text size: it shrinks to its half of the row
          // rather than wrapping or overflowing.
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
