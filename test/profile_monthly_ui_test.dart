// LIFETIME BESTS | THIS MONTH on screen: the tabs and the gallery beneath
// them, the five monthly cards, their exercise filters and scoring histories,
// every non-score state, and narrow phones at large text sizes.
//
// The month shown is genuine server output (see profile_monthly_test.dart).

import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/leaderboard/leaderboard_models.dart';
import 'package:localtest222/profile/core/media_models.dart';
import 'package:localtest222/profile/core/monthly_performance.dart';
import 'package:localtest222/profile/core/re_catalog.dart';
import 'package:localtest222/profile/core/showcase_models.dart';
import 'package:localtest222/profile/core/showcase_v2_models.dart';
import 'package:localtest222/profile/data/showcase_repository.dart';
import 'package:localtest222/profile/ui/big_five_showcase.dart';
import 'package:localtest222/profile/ui/media_grid.dart';
import 'package:localtest222/profile/ui/monthly_showcase.dart';
import 'package:localtest222/profile/ui/nz_month_builder.dart';
import 'package:localtest222/profile/ui/performance_section.dart';
import 'package:localtest222/profile/ui/units.dart';

const String kBench = 'AmfUWbF1DH3I7qPAdh5k';
const String kDbBench = 'kTs5fLSTKjUkUZL10iii';
const String kIncline = 'jtMoW3Nht1k97YgweteC';
const String kChin = 'XM9026peNIu0R8qh7UqY';

Map<String, dynamic> _json(String name) =>
    jsonDecode(File('functions/test/fixtures/$name').readAsStringSync())
        as Map<String, dynamic>;

Map<String, dynamic> _raw() => _json('profile_monthly_sample.json')['snapshot']
    as Map<String, dynamic>;

MonthlyView _view({
  Map<String, dynamic>? raw,
  DateTime? now,
  bool fromCache = false,
}) =>
    MonthlyView.resolve(
      MonthlySource.answered(MonthlySnapshot.fromMap(raw ?? _raw()),
          isFromCache: fromCache),
      now: now ?? DateTime.utc(2026, 11, 28),
      mayUseCache: true,
    );

MonthlyView _viewOf(MonthlySource source, {bool listenerFailed = false}) =>
    MonthlyView.resolve(source,
        now: DateTime.utc(2026, 11, 28),
        mayUseCache: true,
        listenerFailed: listenerFailed);

WeightUnits _kg(String? _) => WeightUnits.kilograms;

void main() {
  Future<void> pump(
    WidgetTester tester,
    Widget child, {
    double width = 412,
    double height = 4000,
    double textScale = 1,
  }) async {
    tester.view.physicalSize = Size(width, height);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(MaterialApp(
      home: MediaQuery(
        data: MediaQueryData(
            size: Size(width, height),
            textScaler: TextScaler.linear(textScale)),
        child: Scaffold(body: child),
      ),
    ));
    await tester.pump();
  }

  Future<void> pumpMonth(
    WidgetTester tester, {
    MonthlyView? view,
    WeightUnits Function(String?) unitsFor = _kg,
    double width = 412,
    double textScale = 1,
  }) =>
      pump(
        tester,
        SingleChildScrollView(
          child: MonthlyShowcase(view: view ?? _view(), unitsFor: unitsFor),
        ),
        width: width,
        textScale: textScale,
      );

  Finder key(String k) => find.byKey(ValueKey<String>(k));
  Finder inside(String k, Finder f) =>
      find.descendant(of: key(k), matching: f);
  Finder inCard(String category, Finder f) =>
      inside('monthly-category-$category', f);

  Future<void> choose(
      WidgetTester tester, String category, String option) async {
    await tester.tap(key('monthly-exercise-picker-$category'));
    await tester.pumpAndSettle();
    await tester.tap(key('monthly-option-$option').last);
    await tester.pumpAndSettle();
  }

  Future<void> toggle(WidgetTester tester, String category) async {
    await tester.tap(key('monthly-history-toggle-$category'));
    await tester.pumpAndSettle();
  }

  String text(WidgetTester tester, String k) =>
      tester.widget<Text>(key(k)).data!;

  group('the two tabs', () {
    /// The profile's own order: achievements, GALLERY, then the media grid.
    Widget profile() {
      final ShowcaseView lifetime = ShowcaseView(
        showcase: ProfileShowcase.empty,
        showcaseV2:
            ProfileShowcaseV2.fromMap(_json('showcase_v2_sample.json')),
      );
      return CustomScrollView(slivers: <Widget>[
        SliverToBoxAdapter(
          child: PerformanceSection(
            previousMonths: const SizedBox(),
            lifetime: BigFiveShowcase(
              view: lifetime,
              units: WeightUnits.kilograms,
              isOwner: true,
              showTitle: false,
              onAddProof: (_) {},
              onOpenProof: (_) {},
              onRemoveProof: (_, __) {},
            ),
            monthly: MonthlyShowcase(view: _view(), unitsFor: _kg),
          ),
        ),
        const SliverToBoxAdapter(child: Text('GALLERY')),
        MediaGrid(
          items: const <ProfileMediaItem>[],
          isOwner: true,
          onOpen: (_) {},
          onRetry: (_) {},
          onDelete: (_) {},
        ),
      ]);
    }

    testWidgets('side by side, with LIFETIME BESTS selected on entry',
        (WidgetTester tester) async {
      await pump(tester, profile());
      expect(find.text('LIFETIME BESTS'), findsOneWidget,
          reason: 'the tab is the only title');
      final Rect a = tester.getRect(key('performance-tab-lifetime'));
      final Rect b = tester.getRect(key('performance-tab-thisMonth'));
      expect(a.top, b.top);
      expect(a.right, closeTo(b.left, 0.01));
      expect(find.byType(CategoryCard), findsNWidgets(5));
      expect(find.text('ADD PROOF'), findsWidgets);
      expect(find.byType(MonthlyCategoryCard), findsNothing);
    });

    testWidgets('each shows only its own section, with the gallery beneath',
        (WidgetTester tester) async {
      await pump(tester, profile());
      void expectGalleryRightBelow(Finder lastCard) {
        final double gap = tester.getTopLeft(find.text('GALLERY')).dy -
            tester.getBottomLeft(lastCard).dy;
        expect(gap, inInclusiveRange(0, 16));
        expect(find.byType(MediaGrid), findsOneWidget);
      }

      expectGalleryRightBelow(find.byType(CategoryCard).last);

      await tester.tap(key('performance-tab-thisMonth'));
      await tester.pumpAndSettle();
      expect(find.byType(MonthlyCategoryCard), findsNWidgets(5));
      expect(find.byType(CategoryCard), findsNothing);
      expect(find.text('ADD PROOF'), findsNothing);
      expectGalleryRightBelow(find.byType(MonthlyCategoryCard).last);

      await tester.tap(key('performance-tab-lifetime'));
      await tester.pumpAndSettle();
      expect(find.byType(CategoryCard), findsNWidgets(5));
      expect(find.byType(MonthlyCategoryCard), findsNothing);
      expectGalleryRightBelow(find.byType(CategoryCard).last);
    });

    testWidgets('switching keeps both sections\' choices',
        (WidgetTester tester) async {
      await pump(tester, profile());
      await tester.tap(key('showcase-exercise-picker-horizontalPress'));
      await tester.pumpAndSettle();
      await tester.tap(key('showcase-option-$kDbBench').last);
      await tester.pumpAndSettle();

      await tester.tap(key('performance-tab-thisMonth'));
      await tester.pumpAndSettle();
      await toggle(tester, 'hipHinge');
      await tester.tap(key('performance-tab-lifetime'));
      await tester.pumpAndSettle();
      expect(
          inside('showcase-category-horizontalPress',
              find.text('Flat Bench Dumbbell Press')),
          findsOneWidget);
      await tester.tap(key('performance-tab-thisMonth'));
      await tester.pumpAndSettle();
      expect(key('monthly-history-hipHinge'), findsOneWidget);
    });

    testWidgets('another profile (a new key) starts at LIFETIME BESTS again',
        (WidgetTester tester) async {
      Widget section(String uid) => PerformanceSection(
            key: ValueKey<String>('performance:$uid'),
            lifetime: const Text('lifetime'),
            previousMonths: const SizedBox(),
            monthly: Text('month of $uid'),
          );
      await pump(tester, section('a'));
      await tester.tap(key('performance-tab-thisMonth'));
      await tester.pump();
      expect(find.text('month of a'), findsOneWidget);
      await pump(tester, section('b'));
      expect(find.text('lifetime'), findsOneWidget);
      expect(find.textContaining('month of', skipOffstage: true), findsNothing);
      expect(find.text('month of a', skipOffstage: false), findsNothing);
    });

    testWidgets('are announced as buttons, with which one is selected',
        (WidgetTester tester) async {
      final SemanticsHandle handle = tester.ensureSemantics();
      await pump(tester, profile());
      expect(
        tester.getSemantics(key('performance-tab-lifetime')),
        isSemantics(
            label: 'LIFETIME BESTS',
            isButton: true,
            isSelected: true,
            hasTapAction: true),
      );
      expect(
        tester.getSemantics(key('performance-tab-thisMonth')),
        isSemantics(
            label: 'THIS MONTH',
            isButton: true,
            isSelected: false,
            hasTapAction: true),
      );
      handle.dispose();
    });
  });

  group('the month', () {
    testWidgets('names the month and shows the total and all five categories',
        (WidgetTester tester) async {
      await pumpMonth(tester);
      expect(find.text('November 2026'), findsOneWidget);
      expect(text(tester, 'monthly-total'),
          formatRePointUnits(_view().month!.totalUnits));
      final List<double> tops = <double>[
        for (final ReCategory c in kReCategories)
          tester.getTopLeft(key('monthly-category-${c.key}')).dy,
      ];
      expect(tops, List<double>.of(tops)..sort(), reason: 'existing order');
      for (final ReCategory c in kReCategories) {
        expect(inCard(c.key, find.text(c.displayName.toUpperCase())),
            findsOneWidget);
        expect(inCard(c.key, find.text(kAllExercisesLabel)), findsOneWidget);
        expect(key('monthly-history-${c.key}'), findsNothing,
            reason: 'collapsed by default');
      }
    });

    testWidgets('"All exercises" shows the whole category and its best score',
        (WidgetTester tester) async {
      await pumpMonth(tester);
      final MonthlyScores press = _view().month!.categories['horizontalPress']!;
      expect(
          inside('monthly-points-horizontalPress',
              find.text(formatRePointUnits(press.totalUnits))),
          findsOneWidget);
      expect(
          inside('monthly-best-horizontalPress',
              find.text(formatRePointUnits(press.best!.pointsUnits))),
          findsOneWidget);
      expect(
          inside('monthly-best-horizontalPress',
              find.text('Bench Press, Barbell · 3 Nov')),
          findsOneWidget);
      expect(inside('monthly-best-squatPattern', find.text('—')),
          findsOneWidget);
    });

    for (final ReCategory c in kReCategories) {
      testWidgets('${c.displayName}: the menu is the catalogue, in its order',
          (WidgetTester tester) async {
        await pumpMonth(tester);
        await tester.tap(key('monthly-exercise-picker-${c.key}'));
        await tester.pumpAndSettle();
        final List<String> options = tester
            .widgetList<PopupMenuItem<String>>(
                find.byType(PopupMenuItem<String>))
            .map((PopupMenuItem<String> i) => i.value!)
            .toList();
        expect(options, <String>[
          'all',
          for (final ReExercise e in reExercisesOfCategory(c.key))
            e.exerciseId,
        ]);
        for (final ReExercise e in reExercisesOfCategory(c.key)) {
          expect(
              inside('monthly-option-${e.exerciseId}',
                  find.text(e.displayName)),
              findsOneWidget);
        }
      });
    }

    testWidgets('choosing an exercise filters that card only, never the total',
        (WidgetTester tester) async {
      await pumpMonth(tester);
      final String total = text(tester, 'monthly-total');
      final MonthlyPerformance month = _view().month!;
      final MonthlyScores db =
          month.categories['horizontalPress']!.forExercise(kDbBench);
      await toggle(tester, 'horizontalPress');
      await choose(tester, 'horizontalPress', kDbBench);

      expect(
          inside('monthly-points-horizontalPress',
              find.text(formatRePointUnits(db.totalUnits))),
          findsOneWidget);
      expect(
          inside('monthly-best-horizontalPress',
              find.text('Flat Bench Dumbbell Press · 10 Nov')),
          findsOneWidget);
      // The history is filtered too, and still names the exercise.
      expect(
          inside('monthly-history-horizontalPress',
              find.text('10 Nov · Flat Bench Dumbbell Press')),
          findsOneWidget);
      expect(
          inside('monthly-history-horizontalPress',
              find.textContaining('Bench Press, Barbell')),
          findsNothing);
      expect(inCard('horizontalPress', find.text('Scoring history (1)')),
          findsOneWidget);

      expect(text(tester, 'monthly-total'), total);
      expect(inCard('hipHinge', find.text(kAllExercisesLabel)), findsOneWidget);
      expect(
          inside(
              'monthly-points-hipHinge',
              find.text(formatRePointUnits(
                  month.categories['hipHinge']!.totalUnits))),
          findsOneWidget);

      // Nothing credited for this one, though it is in the catalogue.
      await choose(tester, 'horizontalPress', kIncline);
      expect(inside('monthly-points-horizontalPress', find.text('0.00')),
          findsOneWidget);
      expect(
          inCard('horizontalPress', find.text('No credited scores this month.')),
          findsOneWidget);
      expect(text(tester, 'monthly-total'), total);

      await choose(tester, 'horizontalPress', 'all');
      expect(inCard('horizontalPress', find.text('Scoring history (3)')),
          findsOneWidget);
    });

    testWidgets('histories open and close independently',
        (WidgetTester tester) async {
      await pumpMonth(tester);
      await toggle(tester, 'horizontalPress');
      await toggle(tester, 'hipHinge');
      expect(key('monthly-history-horizontalPress'), findsOneWidget);
      expect(key('monthly-history-hipHinge'), findsOneWidget);
      expect(key('monthly-history-verticalPull'), findsNothing);
      await toggle(tester, 'horizontalPress');
      expect(key('monthly-history-horizontalPress'), findsNothing);
      expect(key('monthly-history-hipHinge'), findsOneWidget);
    });

    testWidgets('a date is two lines: date and exercise, then five values',
        (WidgetTester tester) async {
      await pumpMonth(tester);
      await toggle(tester, 'horizontalPress');
      const String card = 'monthly-history-horizontalPress';
      for (final String label in <String>[
        'Weight', 'Reps', 'E1RM', 'BW', 'Points',
      ]) {
        expect(inside(card, find.text(label)), findsOneWidget);
      }
      final List<double> tops = <double>[
        for (final String d in <String>['27', '10', '03'])
          tester.getTopLeft(key('monthly-score-2026-11-$d')).dy,
      ];
      expect(tops, List<double>.of(tops)..sort(), reason: 'newest first');

      const String row = 'monthly-score-2026-11-27';
      final List<String> texts = tester
          .widgetList<Text>(inside(row, find.byType(Text)))
          .map((Text t) => t.data!)
          .toList();
      expect(texts, <String>[
        '27 Nov · Bench Press, Barbell',
        '120 kg', '6', '138.9 kg', '90 kg', '86.22',
      ]);
      final Finder cells = inside(row, find.byType(Expanded));
      expect(cells, findsNWidgets(5));
      final Set<double> widths = <double>{
        for (int i = 0; i < 5; i++)
          tester.getSize(cells.at(i)).width.roundToDouble(),
      };
      expect(widths, hasLength(1), reason: 'evenly arranged');

      // The same set at a lower bodyweight earlier in the month scored more,
      // and a lower E1RM can win the day.
      expect(inside('monthly-score-2026-11-03', find.text('85 kg')),
          findsOneWidget);
      expect(inside('monthly-score-2026-11-03', find.text('88.92')),
          findsOneWidget);
      expect(inside('monthly-score-2026-11-10', find.text('60 kg')),
          findsNWidgets(2));
    });

    testWidgets('bodyweight lifts: added load, scored E1RM, and a note saying so',
        (WidgetTester tester) async {
      await pumpMonth(tester);
      await toggle(tester, 'verticalPull');
      const String row = 'monthly-score-2026-11-03';
      expect(inside(row, find.text('3 Nov · Chin-Up')), findsOneWidget);
      expect(inside(row, find.text('+53.5 kg')), findsOneWidget);
      final MonthlyScore chin =
          _view().month!.categories['verticalPull']!.forExercise(kChin).best!;
      expect(chin.record.totalKg, 138.5);
      expect(
          inside(row, find.text(WeightUnits.kilograms.format(chin.e1rmKg!))),
          findsOneWidget);
      expect(find.text(kMonthlyBodyweightNote), findsOneWidget);

      await toggle(tester, 'overheadPress'); // a Triceps Dip with no added load
      expect(inside('monthly-history-overheadPress', find.text('BW')),
          findsNWidgets(2),
          reason: 'the column, and the load');
      await toggle(tester, 'hipHinge');
      expect(
          inside('monthly-history-hipHinge', find.text(kMonthlyBodyweightNote)),
          findsNothing);
    });

    testWidgets('loads follow the owner\'s unit per exercise; points never do',
        (WidgetTester tester) async {
      await pumpMonth(tester,
          unitsFor: (String? id) =>
              id == kBench ? WeightUnits.pounds : WeightUnits.kilograms);
      await toggle(tester, 'horizontalPress');
      const String bench = 'monthly-score-2026-11-27';
      expect(inside(bench, find.text('264.6 lb')), findsOneWidget);
      expect(inside(bench, find.textContaining(' kg')), findsNothing);
      expect(inside(bench, find.text('86.22')), findsOneWidget);
      expect(
          inside('monthly-score-2026-11-10', find.text('60 kg')), findsWidgets);
    });

    testWidgets('a detail that was never recorded is a dash, and it says so',
        (WidgetTester tester) async {
      final Map<String, dynamic> raw = _raw();
      final Map<String, dynamic> month = (raw['months']
          as Map<String, dynamic>)['2026-11'] as Map<String, dynamic>;
      month['status'] = 'partial';
      final Map<String, dynamic> press = (month['categories']
          as Map<String, dynamic>)['horizontalPress'] as Map<String, dynamic>;
      ((press['history'] as List<dynamic>).first as Map<String, dynamic>)
        ..remove('e1rm')
        ..remove('bodyweightKg');
      await pumpMonth(tester, view: _view(raw: raw));
      await toggle(tester, 'horizontalPress');
      expect(inside('monthly-score-2026-11-27', find.text('—')),
          findsNWidgets(2));
      expect(find.textContaining('Points are complete'), findsOneWidget);
      expect(inside('monthly-score-2026-11-27', find.text('86.22')),
          findsOneWidget);
    });

    testWidgets('a screen reader hears each value with its name',
        (WidgetTester tester) async {
      final SemanticsHandle handle = tester.ensureSemantics();
      await pumpMonth(tester);
      expect(
        tester.getSemantics(key('monthly-history-toggle-horizontalPress')),
        isSemantics(
            label: 'Scoring history (3)',
            isButton: true,
            hasExpandedState: true,
            isExpanded: false,
            hasTapAction: true),
      );
      await toggle(tester, 'horizontalPress');
      for (final String label in <String>[
        'Weight 120 kg', 'Reps 6', 'E1RM 138.9 kg', 'BW 90 kg', 'Points 86.22',
      ]) {
        expect(find.bySemanticsLabel(label), findsWidgets, reason: label);
      }
      handle.dispose();
    });
  });

  group('when there are no scores to show', () {
    testWidgets('a confirmed empty month shows zero and all five categories',
        (WidgetTester tester) async {
      await pumpMonth(tester, view: _view(now: DateTime.utc(2026, 12, 2)));
      expect(find.text('December 2026'), findsOneWidget);
      expect(text(tester, 'monthly-total'), '0.00');
      expect(find.text('No scored lifts yet this month.'), findsOneWidget);
      expect(find.byType(MonthlyCategoryCard), findsNWidgets(5));
    });

    final Map<MonthlyStatus, MonthlyView> others =
        <MonthlyStatus, MonthlyView>{
      MonthlyStatus.loading: _viewOf(const MonthlySource.pending()),
      MonthlyStatus.denied: _viewOf(const MonthlySource.denied()),
      MonthlyStatus.failed:
          _viewOf(const MonthlySource.pending(), listenerFailed: true),
      MonthlyStatus.notReady:
          _viewOf(const MonthlySource.answered(null, isFromCache: false)),
      MonthlyStatus.stale: _view(now: DateTime.utc(2027, 2, 2)),
      MonthlyStatus.waiting:
          _view(now: DateTime.utc(2026, 12, 2), fromCache: true),
    };
    others.forEach((MonthlyStatus status, MonthlyView view) {
      testWidgets('${status.name}: says so, with the month and no numbers',
          (WidgetTester tester) async {
        expect(view.status, status);
        await pumpMonth(tester, view: view);
        expect(find.text(monthlyStatusMessage(status)!), findsOneWidget);
        expect(find.text(describeMonthKey(view.periodKey)), findsOneWidget);
        expect(key('monthly-total'), findsNothing);
        expect(find.textContaining('0.00'), findsNothing);
        expect(find.byType(MonthlyCategoryCard), findsNothing);
      });
    });

    test('every one of those messages is different', () {
      final Set<String> messages = <String>{
        for (final MonthlyStatus s in others.keys) monthlyStatusMessage(s)!,
      };
      expect(messages, hasLength(others.length));
    });

    testWidgets('offline scores are labelled as a saved copy',
        (WidgetTester tester) async {
      await pumpMonth(tester, view: _view(fromCache: true));
      expect(find.textContaining('Saved copy'), findsOneWidget);
      expect(find.byType(MonthlyCategoryCard), findsNWidgets(5));
      await pumpMonth(tester);
      expect(find.textContaining('Saved copy'), findsNothing);
    });
  });

  group('when the month changes', () {
    late DateTime now;

    Future<void> pumpPage(WidgetTester tester) => pump(
          tester,
          SingleChildScrollView(
            child: NzMonthBuilder(
              clock: () => now,
              builder: (_) =>
                  MonthlyShowcase(view: _view(now: now), unitsFor: _kg),
            ),
          ),
        );

    testWidgets('an open page changes by itself at NZ midnight, month by month',
        (WidgetTester tester) async {
      now = DateTime.utc(2026, 11, 30, 10, 59); // a minute to go (NZDT)
      await pumpPage(tester);
      expect(find.text('November 2026'), findsOneWidget);
      now = DateTime.utc(2026, 11, 30, 11);
      await tester.pump(const Duration(minutes: 1));
      expect(find.text('December 2026'), findsOneWidget);
      expect(text(tester, 'monthly-total'), '0.00');
      // Re-armed: the month after changes too.
      now = DateTime.utc(2026, 12, 31, 11);
      await tester.pump(const Duration(days: 31));
      expect(find.text('January 2027'), findsOneWidget);
    });

    testWidgets('resuming after it changed shows the new month',
        (WidgetTester tester) async {
      now = DateTime.utc(2026, 11, 28);
      await pumpPage(tester);
      tester.binding
          .handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      now = DateTime.utc(2026, 12, 5);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
      expect(find.text('December 2026'), findsOneWidget);
    });

    testWidgets('its timer ends with the page', (WidgetTester tester) async {
      now = DateTime.utc(2026, 11, 2); // four weeks left on the timer
      await pumpPage(tester);
      await tester.pumpWidget(const SizedBox());
      // The framework fails this test if any timer is still pending.
    });
  });

  group('narrow phones and large text', () {
    for (final double width in <double>[320, 360, 412]) {
      for (final double scale in <double>[1, 1.3, 2]) {
        testWidgets('${width.toInt()} px at ${scale}x: nothing overflows',
            (WidgetTester tester) async {
          // Any overflow is reported as an exception, which fails the test.
          await pump(
            tester,
            SingleChildScrollView(
              child: PerformanceSection(
                lifetime: const SizedBox(),
                previousMonths: const SizedBox(),
                monthly: MonthlyShowcase(
                    view: _view(), unitsFor: (_) => WeightUnits.pounds),
              ),
            ),
            width: width,
            height: 6000,
            textScale: scale,
          );
          for (final PerformanceTab tab in PerformanceTab.values) {
            expect(
                tester.getSize(key('performance-tab-${tab.name}')).height,
                greaterThanOrEqualTo(48));
          }
          await tester.tap(key('performance-tab-thisMonth'));
          await tester.pumpAndSettle();
          for (final ReCategory c in kReCategories) {
            for (final String control in <String>[
              'monthly-exercise-picker-${c.key}',
              'monthly-history-toggle-${c.key}',
            ]) {
              expect(tester.getSize(key(control)).height,
                  greaterThanOrEqualTo(48),
                  reason: control);
            }
            await toggle(tester, c.key);
          }
          // Every value stays on its one line, inside the screen.
          for (final Element row in find
              .byWidgetPredicate((Widget w) =>
                  w.key is ValueKey<String> &&
                  (w.key! as ValueKey<String>)
                      .value
                      .startsWith('monthly-score-'))
              .evaluate()) {
            final Finder cells = find.descendant(
                of: find.byElementPredicate((Element e) => e == row),
                matching: find.byType(Expanded));
            expect(cells, findsNWidgets(5));
            final double y = tester.getCenter(cells.first).dy;
            for (int i = 0; i < 5; i++) {
              final Rect r = tester.getRect(cells.at(i));
              expect(r.center.dy, closeTo(y, 0.5));
              expect(r.left, greaterThanOrEqualTo(0));
              expect(r.right, lessThanOrEqualTo(width));
            }
          }
          expect(
              find.byWidgetPredicate((Widget w) =>
                  w is Scrollable && w.axis == Axis.horizontal),
              findsNothing);
          expect(tester.takeException(), isNull);
        });
      }
    }
  });
}
