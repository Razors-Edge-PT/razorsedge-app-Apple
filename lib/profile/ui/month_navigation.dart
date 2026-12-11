import 'package:flutter/material.dart';

import '../../leaderboard/leaderboard_models.dart' show describeMonthKey;
import 'profile_theme.dart';

class MonthNavigation extends StatelessWidget {
  const MonthNavigation({
    super.key,
    required this.month,
    required this.onPrevious,
    required this.onNext,
  });

  final String month;
  final VoidCallback? onPrevious;
  final VoidCallback? onNext;

  @override
  Widget build(BuildContext context) {
    return Row(
      children: <Widget>[
        IconButton(
          tooltip: 'Previous month',
          onPressed: onPrevious,
          color: ProfilePalette.action,
          icon: const Icon(Icons.chevron_left),
        ),
        Expanded(
          child: Semantics(
            liveRegion: true,
            child: Text(
              describeMonthKey(month),
              textAlign: TextAlign.center,
              style: ProfileText.liftName(context),
            ),
          ),
        ),
        IconButton(
          tooltip: 'Next month',
          onPressed: onNext,
          color: ProfilePalette.action,
          icon: const Icon(Icons.chevron_right),
        ),
      ],
    );
  }
}
