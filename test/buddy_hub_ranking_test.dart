import 'package:fake_cloud_firestore/fake_cloud_firestore.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/social/buddy_repository.dart';
import 'package:localtest222/social/ui/buddy_hub_button.dart';
import 'package:localtest222/social/ui/user_row.dart';
import 'package:localtest222/social/user_search_repository.dart';

void main() {
  late FakeFirebaseFirestore db;
  setUp(() => db = FakeFirebaseFirestore());

  Future<void> openPeople(WidgetTester tester, List<String> handles) async {
    await db.doc('socialGraph/viewer').set({'friends': handles});
    for (final handle in handles) {
      await db.doc('userSearchIndex/$handle').set({
        'username': handle,
        'displayName': 'Athlete $handle',
      });
    }
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          appBar: AppBar(
            actions: [
              BuddyHubButton(
                buddies: BuddyRepository(firestore: db, overrideUid: 'viewer'),
                search: UserSearchRepository(firestore: db),
              ),
            ],
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.tap(find.byIcon(Icons.groups_outlined));
    await tester.pumpAndSettle();
  }

  Future<void> score(String uid, int units, {String period = 'all_time'}) => db
      .doc('leaderboards/$period/entries/$uid')
      .set({'uid': uid, 'totalPointsUnits': units});

  Finder inRow(String handle, String label) => find.descendant(
    of: find.ancestor(
      of: find.text('@$handle'),
      matching: find.byType(BuddyUserRow),
    ),
    matching: find.text(label),
  );

  testWidgets(
    'header opens People ranked by official units, with handles and controls',
    (tester) async {
      await score('zed', 123456);
      await score('Bee', 50000);
      await score('alpha', 50000);
      await score('absent', 9000000, period: '2026-12');
      await db.doc('users_public/absent').set({'rePoints': 99999});
      await openPeople(tester, ['absent', 'Bee', 'alpha', 'zed']);

      final rows = tester.widgetList<BuddyUserRow>(find.byType(BuddyUserRow));
      expect(rows.map((row) => row.handle), [
        '@zed',
        '@alpha',
        '@Bee',
        '@absent',
      ]);
      expect(inRow('zed', 'All Time RE Points: 12.35'), findsOneWidget);
      expect(inRow('alpha', 'All Time RE Points: 5.00'), findsOneWidget);
      expect(inRow('Bee', 'All Time RE Points: 5.00'), findsOneWidget);
      expect(inRow('absent', 'All Time RE Points: —'), findsOneWidget);
      expect(inRow('zed', 'Athlete zed'), findsOneWidget);
      expect(find.byType(BuddyAvatar), findsNWidgets(4));
      expect(find.byTooltip('Manage your buddy Athlete zed'), findsOneWidget);
      expect(rows.every((row) => row.onTap != null), isTrue);
    },
  );

  testWidgets(
    'returning from a buddy action and resuming respect new opt-outs',
    (tester) async {
      await score('sam', 123456);
      await openPeople(tester, ['sam']);
      expect(inRow('sam', 'All Time RE Points: 12.35'), findsOneWidget);
      await tester.tap(find.byTooltip('Manage your buddy Athlete sam'));
      await tester.pumpAndSettle();
      await db.doc('leaderboards/all_time/entries/sam').delete();
      await tester.tap(find.text('Cancel'));
      await tester.pumpAndSettle();
      expect(inRow('sam', 'All Time RE Points: —'), findsOneWidget);

      await score('sam', 25000);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();
      expect(inRow('sam', 'All Time RE Points: 2.50'), findsOneWidget);
      await db.doc('leaderboards/all_time/entries/sam').delete();
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();
      expect(inRow('sam', 'All Time RE Points: —'), findsOneWidget);
    },
  );

  testWidgets(
    'People refreshes after another tab or a search covered the list',
    (tester) async {
      await score('sam', 123456);
      await openPeople(tester, ['sam']);
      await tester.tap(find.text('ACTIVITY'));
      await tester.pumpAndSettle();
      await db.doc('leaderboards/all_time/entries/sam').delete();
      await tester.tap(find.text('PEOPLE'));
      await tester.pumpAndSettle();
      expect(inRow('sam', 'All Time RE Points: —'), findsOneWidget);
      await tester.enterText(find.byType(TextField), 's');
      await tester.pumpAndSettle();
      expect(find.text('Keep typing'), findsOneWidget);
      await score('sam', 12500);
      await tester.tap(find.byTooltip('Clear search'));
      await tester.pumpAndSettle();
      expect(inRow('sam', 'All Time RE Points: 1.25'), findsOneWidget);
    },
  );
}
