import 'dart:async';
import 'dart:math' as math;
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import 'package:table_calendar/table_calendar.dart';

import 'aurelian/aurelian_bus.dart';
import 'aurelian/aurelian_command.dart';
import 'app_drawer.dart';
import 'app_theme.dart';
import 'bb3_week_planner.dart';
import 'coach_home_screen.dart';
import 'coach_mode/athlete_coaching_screen.dart';
import 'exercise_details_screen.dart';
import 'home_v2_app_bar.dart';
import 'home_v2_calendar_service.dart';
import 'home_v2_controller.dart';
import 'main.dart';
import 'planned_blocks_screen.dart';
import 'profile/profile_screen.dart';
import 'profile_page.dart';
import 'social/feed_repository.dart';
import 'home/home_community_section.dart';
import 'social/open_feed_post.dart';
import 'templates.dart';
import 'user_context.dart';
import 'user_settings.dart';
import 'membership_gate.dart';
import 'social/ui/buddy_hub_button.dart';
import 'social/ui/dm_badge_button.dart';
import 'startup_trace.dart';
import 'pinch_zoom_area.dart';

/// Opens GoodLift's Analytics (ExerciseDetailsScreen) for the selected athlete
/// — the one route both Home Analytics cards and "open analytics" by voice use.
void pushExerciseAnalytics(BuildContext context) {
  final uc = UserContext.of(context, listen: false);
  Navigator.of(context).push(
    MaterialPageRoute(
      builder: (_) => ChangeNotifierProvider<UserContext>.value(
        value: uc,
        child: const ExerciseDetailsScreen(),
      ),
    ),
  );
}

// Private to this file — avoids name collision with home_screen.dart's SelectedFeed.

class HomeScreen2 extends StatefulWidget {
  const HomeScreen2({super.key});

  // ── Layout / gesture contract (shared with the widget tests) ──────────────

  /// One Quick Access card.
  static const double kQuickAccessCardHeight = 120;

  /// The Quick Access strip: two cards + the 8px gap + 12px of slack.
  static const double kQuickAccessHeight = 260;

  /// …plus room for a first-time "Tap here …" cue label above a card.
  static const double kQuickAccessCueHeight = 276;

  /// Page padding: 14px under the app bar, 16px elsewhere.
  static const EdgeInsets kPagePadding = EdgeInsets.fromLTRB(16, 14, 16, 16);

  /// The calendar header, with 4px (not the package's 8px) above it.
  static const HeaderStyle kCalendarHeaderStyle = HeaderStyle(
    formatButtonVisible: false,
    titleCentered: true,
    headerPadding: EdgeInsets.only(top: 4, bottom: 8),
  );

  /// Horizontal swipes page months; vertical drags are NOT claimed by the
  /// calendar (its vertical swipe only switches formats, and there is one), so
  /// a vertical drag begun anywhere on it scrolls the Home page.
  static const AvailableGestures kCalendarGestures =
      AvailableGestures.horizontalSwipe;

  @override
  State<HomeScreen2> createState() => _HomeScreen2State();
}

class _HomeScreen2State extends State<HomeScreen2> with RouteAware {
  final HomeV2Controller _ctrl = HomeV2Controller();
  late final UserContext _uc;
  bool _ucBound = false;
  bool _startupDone = false;
  bool _tracedFirstBuild = false;
  String _lastActingUid = '';

  final GlobalKey<ScaffoldState> _scaffoldKey = GlobalKey<ScaffoldState>();
  static const double kFeatureCardWidth = 150;

  DateTime _focusedDay = DateTime.now();
  DateTime? _selectedDay;

  /// The page's own scroll controller. The buddy feed below the calendar
  /// pages from it instead of nesting a second scrollable inside this one.
  final ScrollController _homeScrollCtrl = ScrollController();

  /// Voice selects Feed | Leaderboard through the section's own switch.
  final HomeCommunityController _community = HomeCommunityController();
  final GlobalKey _communityKey = GlobalKey();

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  /// Aurelian voice bridge registration ("enter workout", "open analytics").
  Object? _aurelianHandle;

  @override
  void initState() {
    super.initState();
    debugPrint('🏠 [HOME2:initState] created');
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      _aurelianHandle = AurelianCommandBus.instance
          .register(AurelianScopeKind.home, _onAurelianCommand);
    });
  }

  /// Voice runs exactly the Quick Access cards' and top bar's own paths,
  /// readiness checks and coach entitlement included.
  Future<AurelianResult?> _onAurelianCommand(AurelianCommand command) async {
    if (!mounted) return null;
    switch (command.kind) {
      case AurelianCommandKind.openWorkout:
        return _openWorkout()
            ? const AurelianResult.ok('Workout opened')
            : AurelianResult.unavailable(_blockNotReadyMessage());
      case AurelianCommandKind.openAnalytics:
        if (_dialogOnTop()) return _closeDialogFirst;
        _openAnalytics();
        return const AurelianResult.ok('Analytics opened');
      case AurelianCommandKind.navigate:
        return _voiceNavigate(command.destination!);
      default:
        return null;
    }
  }

  static const AurelianResult _closeDialogFirst =
      AurelianResult.unavailable('Close the open dialog first');

  /// Whether a dialog or sheet is the top route (voice never opens a page
  /// over one: it may hold unsaved text). Reads the top route without popping.
  bool _dialogOnTop() {
    bool popup = false;
    Navigator.of(context).popUntil((Route<dynamic> r) {
      popup = r is PopupRoute;
      return true;
    });
    return popup;
  }

  Future<AurelianResult> _voiceNavigate(AurelianDestination d) async {
    if (_dialogOnTop()) return _closeDialogFirst;
    final bool homeShown = ModalRoute.of(context)?.isCurrent ?? true;
    final bool coach = UserContext.of(context, listen: false).hasCoachMode;
    bool opened;
    switch (d) {
      case AurelianDestination.bodyWeightTracker:
        opened = _openBodyWeightTracker();
      case AurelianDestination.workoutPlanner:
        opened = _openWorkoutPlanner();
      case AurelianDestination.profile:
        opened = _openProfile();
      case AurelianDestination.blockPlanner2:
        opened = _openBlockPlanner2();
      case AurelianDestination.weekPlanner:
        opened = _openWeekPlanner();
      case AurelianDestination.settings:
        opened = _openSettings();
      case AurelianDestination.coachDashboard:
        // The card is only on coach accounts' Home.
        if (!coach) {
          return const AurelianResult.unavailable(
              'Coach Dashboard is for coach accounts');
        }
        opened = _openCoachDashboard();
      case AurelianDestination.coaching:
        if (coach) {
          return const AurelianResult.unavailable(
              'Coaching is for athlete accounts — say "coach dashboard"');
        }
        opened = _openCoaching();
      case AurelianDestination.buddyHub:
        unawaited(BuddyHubButton.open(context,
            actingAsOtherAccount:
                !UserContext.of(context, listen: false).isActingAsSelf));
        opened = true;
      case AurelianDestination.messages:
        unawaited(DmBadgeButton.open(context));
        opened = true;
      case AurelianDestination.menu:
        if (!homeShown) return _goHomeFirst(d);
        _scaffoldKey.currentState?.openDrawer();
        opened = true;
      case AurelianDestination.feed:
      case AurelianDestination.leaderboard:
        if (!homeShown) return _goHomeFirst(d);
        opened = _community.select(d == AurelianDestination.feed
            ? HomeCommunityTab.feed
            : HomeCommunityTab.leaderboard);
        if (!opened) {
          return AurelianResult.unavailable(_blockNotReadyMessage());
        }
        final BuildContext? section = _communityKey.currentContext;
        if (section != null && section.mounted) {
          await Scrollable.ensureVisible(section,
              duration: const Duration(milliseconds: 250));
        }
    }
    return opened
        ? AurelianResult.ok(d.label)
        : AurelianResult.unavailable(_blockNotReadyMessage());
  }

  AurelianResult _goHomeFirst(AurelianDestination d) => AurelianResult.unavailable(
      '${d.label} is on the Home screen — go back to Home first');

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();

    if (!_ucBound) {
      _uc = context.read<UserContext>();
      _ucBound = true;
      _uc.addListener(_onUserContextChange);
      _ctrl.addListener(_onControllerNotify);
    }

    final ModalRoute<dynamic>? route = ModalRoute.of(context);
    if (route != null) routeObserver.subscribe(this, route);

    if (!_startupDone) {
      _startupDone = true;
      final uc = Provider.of<UserContext>(context, listen: false);
      _lastActingUid = uc.actingAsUid;
      unawaited(_ctrl.onInitialStartup(uc: uc, initialMonth: _focusedDay));
    }
  }

  @override
  void dispose() {
    AurelianCommandBus.instance.unregister(_aurelianHandle);
    if (_ucBound) {
      _uc.removeListener(_onUserContextChange);
      _ctrl.removeListener(_onControllerNotify);
    }
    routeObserver.unsubscribe(this);
    _ctrl.dispose();
    _homeScrollCtrl.dispose();
    debugPrint('🏠 [HOME2] dispose()');
    super.dispose();
  }

  @override
  void didPopNext() {
    if (!mounted) return;
    // Defence-in-depth: drop any focus left over from the route above (e.g. a
    // WES2 numeric field) so an orphaned iOS keyboard cannot linger over Home.
    // Safe here because didPopNext only fires on return from a child route,
    // where Home has no legitimately-focused input. NOT a blanket build()
    // unfocus — the root-cause fix is WES2's _exitToPreviousRoute.
    FocusManager.instance.primaryFocus?.unfocus();
    final uc = Provider.of<UserContext>(context, listen: false);
    unawaited(_ctrl.onReturnedToHome(
      actingUid: uc.actingAsUid,
      month: _focusedDay,
    ));
  }

  // ── Listeners ──────────────────────────────────────────────────────────────

  void _onControllerNotify() {
    if (mounted) setState(() {});
  }

  void _onUserContextChange() {
    if (!mounted || !_ucBound) return;
    final uc = Provider.of<UserContext>(context, listen: false);
    final newUid = uc.actingAsUid;
    if (newUid == _lastActingUid) return;
    _lastActingUid = newUid;
    unawaited(_ctrl.onActingUserChanged(
      newUid: newUid,
      uc: uc,
      month: _focusedDay,
    ));
  }

  // ── UI helpers ─────────────────────────────────────────────────────────────

  bool _isBlockReady() {
    if (_ctrl.isFirstTimeSetup) return false;
    if (!_ctrl.blockSetupComplete) return false;
    final uc = UserContext.of(context, listen: false);
    return uc.activeBlockId?.isNotEmpty == true;
  }

  String _blockNotReadyMessage() => _ctrl.isFirstTimeSetup
      ? 'Setting up your training profile, please wait a moment...'
      : 'Training data is loading, please wait...';

  void _showBlockNotReadySnack() {
    ScaffoldMessenger.of(context)
        .showSnackBar(SnackBar(content: Text(_blockNotReadyMessage())));
  }

  /// Enter Workout: the gated WES2 route for the selected athlete. False (and
  /// nothing opened) while the training block is not ready.
  bool _openWorkout() {
    if (!_isBlockReady()) {
      _showBlockNotReadySnack();
      return false;
    }
    final uc = UserContext.of(context, listen: false);
    Navigator.push(
      context,
      MaterialPageRoute(
        builder: (_) => ChangeNotifierProvider<UserContext>.value(
          value: uc,
          child: gatedWes2(),
        ),
      ),
    );
    return true;
  }

  void _openAnalytics() => pushExerciseAnalytics(context);

  // Home card destinations: one path each, for the card and for voice.
  // Each returns false (after the card's own "not ready" snackbar) when the
  // card would not open it right now.

  void _pushWithUserContext(Widget child) {
    final uc = UserContext.of(context, listen: false);
    Navigator.of(context).push(
      MaterialPageRoute(
        builder: (_) => ChangeNotifierProvider<UserContext>.value(
          value: uc,
          child: child,
        ),
      ),
    );
  }

  bool _openBodyWeightTracker() {
    Navigator.pushNamed(context, '/body_weight');
    return true;
  }

  bool _openWorkoutPlanner() {
    // Block only while first-time setup is actively running. A missing active
    // block must NOT dead-end here — TemplatesScreen has its own repair path
    // for that state.
    if (_ctrl.isFirstTimeSetup) {
      _showBlockNotReadySnack();
      return false;
    }
    _pushWithUserContext(const TemplatesScreen());
    return true;
  }

  bool _openProfile() {
    _pushWithUserContext(const ProfilePage());
    return true;
  }

  /// The single planner entry: it opens the shared planned-block selection
  /// screen, which hands the chosen block (or a new draft) to Block Planner 2.
  bool _openBlockPlanner2() {
    if (_ctrl.isFirstTimeSetup) {
      _showBlockNotReadySnack();
      return false;
    }
    openPlannedBlocks(context, PlannedBlocksDestination.blockPlanner2);
    return true;
  }

  bool _openWeekPlanner() {
    if (!_isBlockReady()) {
      _showBlockNotReadySnack();
      return false;
    }
    _pushWithUserContext(const BB3WeekPlanner());
    return true;
  }

  bool _openSettings() {
    _pushWithUserContext(const UserSettingsScreen());
    return true;
  }

  bool _openCoachDashboard() {
    _pushWithUserContext(const CoachHomeScreen());
    return true;
  }

  bool _openCoaching() {
    Navigator.of(context).push(
      MaterialPageRoute(builder: (_) => const AthleteCoachingScreen()),
    );
    return true;
  }

  Widget _buildQACard({
    Key? key,
    required IconData icon,
    required String label,
    required VoidCallback onTap,
    Color? iconColor,
    Widget? iconWidget,
  }) {
    return HomeQuickAccessCard(
      key: key,
      icon: icon,
      label: label,
      onTap: onTap,
      iconColor: iconColor,
      iconWidget: iconWidget,
    );
  }

  Widget _buildQAColumn(Widget top, Widget bottom) {
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [top, const SizedBox(height: 8), bottom],
    );
  }

  Widget _buildSetupBody() {
    return Center(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 32),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const CircularProgressIndicator(),
            const SizedBox(height: 24),
            Text(
              _ctrl.setupStatusMessage,
              textAlign: TextAlign.left,
              style: Theme.of(context)
                  .textTheme
                  .bodyLarge
                  ?.copyWith(color: Colors.white),
            ),
          ],
        ),
      ),
    );
  }

  // ── Calendar day helper ────────────────────────────────────────────────────

  /// Builds a single calendar day cell with the correct state visual.
  /// Colours come from [_HomeV2CalendarColors.of] — see that class for sourcing.
  Widget _buildCalendarDay(
    BuildContext context,
    DateTime date,
    HomeV2CalendarDayKind kind, {
    bool isToday = false,
    bool isSelected = false,
  }) {
    final cs = Theme.of(context).colorScheme;
    final cc = _HomeV2CalendarColors.of(context);

    Color? bgColor;
    if (isSelected) {
      bgColor = cs.primary;
    } else if (isToday) {
      bgColor = Colors.white24;
    }

    if (kind == HomeV2CalendarDayKind.mixed) {
      return Padding(
        padding: const EdgeInsets.all(6),
        // StackFit.expand forces the Container to fill the painted circle area,
        // which matters when bgColor is set (today/selected states).
        child: Stack(
          fit: StackFit.expand,
          children: [
            Container(
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: bgColor,
              ),
              alignment: Alignment.center,
              child: Text(
                '${date.day}',
                style: TextStyle(
                  color: Colors.white,
                  fontWeight: isToday ? FontWeight.bold : null,
                ),
              ),
            ),
            CustomPaint(
              painter: _SplitCirclePainter(
                topColor: cc.completed,
                bottomColor: cc.planned,
              ),
            ),
          ],
        ),
      );
    }

    Color? borderColor;
    if (isSelected) {
      borderColor = cs.secondary;
    } else if (isToday) {
      borderColor = cs.tertiary;
    } else if (kind == HomeV2CalendarDayKind.planned) {
      borderColor = cc.planned;
    } else if (kind == HomeV2CalendarDayKind.completed) {
      borderColor = cc.completed;
    }

    return Container(
      margin: const EdgeInsets.all(6),
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        color: bgColor,
        border: borderColor != null
            ? Border.all(color: borderColor, width: 2)
            : null,
      ),
      alignment: Alignment.center,
      child: Text(
        '${date.day}',
        style: TextStyle(
          color: Colors.white,
          fontWeight: isToday ? FontWeight.bold : null,
        ),
      ),
    );
  }

  // ── Build ──────────────────────────────────────────────────────────────────

  @override
  Widget build(BuildContext context) {
    // Watch UserContext so the coach-check and uc-bound widgets stay reactive.
    context.watch<UserContext>();

    if (!_tracedFirstBuild) {
      _tracedFirstBuild = true;
      StartupTrace.homeFirstBuild();
    }

    return Scaffold(
      key: _scaffoldKey,
      appBar: HomeV2AppBar(
        scaffoldKey: _scaffoldKey,
        displayName: _ctrl.actingDisplayName,
      ),
      drawer: const AppDrawer(),
      body: SafeArea(
        top: false,
        minimum: const EdgeInsets.only(bottom: 16),
        // Photograph-style pinch zoom for the page body (the app bar stays
        // anchored). At 100% it is layout-, paint- and gesture-transparent.
        child: PinchZoomArea(
        child: _ctrl.isFirstTimeSetup
            ? _buildSetupBody()
            : SingleChildScrollView(
                controller: _homeScrollCtrl,
                padding: HomeScreen2.kPagePadding,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    // ── Coach invitations ─────────────────────────────────────
                    // Renders nothing at all when there are none, so the
                    // existing Home layout is unchanged for most users. Kept
                    // entirely separate from Gymbro/buddy requests.
                    const CoachInvitationBanner(),

                    // ── Quick Access ──────────────────────────────────────────
                    SizedBox(
                      height: (!_ctrl.wpDone || !_ctrl.wesDone)
                          ? HomeScreen2.kQuickAccessCueHeight
                          : HomeScreen2.kQuickAccessHeight,
                      child: SingleChildScrollView(
                        scrollDirection: Axis.horizontal,
                        child: Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            // Column 1: Enter Workout / Body Weight Tracker
                            _buildQAColumn(
                              _GlowingCueWrapper(
                                active: _ctrl.wpDone && !_ctrl.wesDone,
                                label: 'Tap here next',
                                child: _buildQACard(
                                  icon: Icons.fitness_center,
                                  label: 'Enter\nWorkout',
                                  onTap: () {
                                    _openWorkout();
                                  },
                                  iconWidget: SizedBox(
                                    width: 52,
                                    height: 56,
                                    child: Stack(
                                      clipBehavior: Clip.none,
                                      children: [
                                        Icon(Icons.fitness_center,
                                            size: 44,
                                            color: Theme.of(context)
                                                .colorScheme
                                                .secondary),
                                        Positioned(
                                          right: -2,
                                          bottom: -2,
                                          child: Icon(Icons.bolt,
                                              size: 20,
                                              color: Theme.of(context)
                                                  .colorScheme
                                                  .tertiary),
                                        ),
                                      ],
                                    ),
                                  ),
                                ),
                              ),
                              _buildQACard(
                                icon: Icons.monitor_weight,
                                label: 'Body\nWeight\nTracker',
                                onTap: _openBodyWeightTracker,
                              ),
                            ),
                            // Column 2: Workout Planner / Profile
                            _buildQAColumn(
                              _GlowingCueWrapper(
                                active: !_ctrl.wpDone,
                                label: 'Tap here first',
                                child: _buildQACard(
                                  icon: Icons.view_list,
                                  label: 'Workout\nPlanner',
                                  onTap: _openWorkoutPlanner,
                                ),
                              ),
                              _buildQACard(
                                icon: Icons.person_outline,
                                label: 'Profile',
                                onTap: _openProfile,
                              ),
                            ),
                            // Column 3: Block Planner 2 / Week Planner.
                            // The single planner entry: it opens the shared
                            // planned-block selection screen, which hands the
                            // chosen block (or a new draft) to Block Planner 2.
                            _buildQAColumn(
                              _buildQACard(
                                key: const ValueKey('qa-block-planner-2'),
                                icon: Icons.track_changes,
                                label: 'Block\nPlanner 2',
                                onTap: _openBlockPlanner2,
                              ),
                              _buildQACard(
                                icon: Icons.calendar_view_week,
                                label: 'Week\nPlanner',
                                onTap: _openWeekPlanner,
                              ),
                            ),
                            // Column 4: Settings / Coach Dashboard (coach) or
                            // Analytics (non-coach — directly right of Week
                            // Planner, underneath Settings).
                            _buildQAColumn(
                              _buildQACard(
                                icon: Icons.settings_outlined,
                                label: 'Settings',
                                onTap: _openSettings,
                              ),
                              // Coaches keep the Coach Dashboard here
                              // unchanged; everyone else gets Analytics.
                              // hasCoachMode prefers the server-authoritative
                              // entitlement over the mirrored claim, so a
                              // suspended coach falls back to the athlete view.
                              UserContext.of(context).hasCoachMode
                                  ? _buildQACard(
                                      icon: Icons.supervisor_account,
                                      label: 'Coach\nDashboard',
                                      iconColor: Colors.amberAccent,
                                      onTap: _openCoachDashboard,
                                    )
                                  : _buildQACard(
                                      icon: Icons.insights,
                                      label: 'Analytics',
                                      onTap: _openAnalytics,
                                    ),
                            ),
                            // Column 5: Coaching (moved here for non-coach
                            // accounts, since Analytics now sits in their
                            // column-4 second row) / Analytics (coach
                            // accounts — Coach Dashboard is retained above).
                            _buildQAColumn(
                              UserContext.of(context).hasCoachMode
                                  ? _buildQACard(
                                      icon: Icons.insights,
                                      label: 'Analytics',
                                      onTap: _openAnalytics,
                                    )
                                  : _buildQACard(
                                      icon: Icons.supervisor_account_outlined,
                                      label: 'Coaching',
                                      onTap: _openCoaching,
                                    ),
                              const SizedBox(
                                  width: kFeatureCardWidth,
                                  height: HomeScreen2.kQuickAccessCardHeight),
                            ),
                          ],
                        ),
                      ),
                    ),

                    const SizedBox(height: 3),

                    // ── Calendar ─────────────────────────────────────────────
                    TableCalendar(
                      firstDay: DateTime.utc(2020, 1, 1),
                      lastDay: DateTime.utc(2100, 12, 31),
                      focusedDay: _focusedDay,
                      calendarFormat: CalendarFormat.month,
                      availableCalendarFormats: const {
                        CalendarFormat.month: 'Month',
                      },
                      headerStyle: HomeScreen2.kCalendarHeaderStyle,
                      availableGestures: HomeScreen2.kCalendarGestures,
                      selectedDayPredicate: (day) =>
                          isSameDay(_selectedDay, day),
                      onDaySelected: (selectedDay, focusedDay) {
                        setState(() {
                          _selectedDay = selectedDay;
                          _focusedDay = focusedDay;
                        });
                        _ctrl.updateFocusedMonth(focusedDay);

                        if (!_isBlockReady()) {
                          _showBlockNotReadySnack();
                          return;
                        }

                        final userContext =
                            UserContext.of(context, listen: false);
                        Navigator.push(
                          context,
                          MaterialPageRoute(
                            builder: (_) =>
                                ChangeNotifierProvider<UserContext>.value(
                              value: userContext,
                              child: gatedWes2(initialDate: selectedDay),
                            ),
                          ),
                        );
                      },
                      onPageChanged: (focusedDay) {
                        setState(() => _focusedDay = focusedDay);
                        _ctrl.updateFocusedMonth(focusedDay);
                        unawaited(_ctrl.refreshCalendar(
                          focusedDay,
                          uid: Provider.of<UserContext>(context, listen: false)
                              .actingAsUid,
                        ));
                      },
                      calendarBuilders: CalendarBuilders(
                        defaultBuilder: (context, date, _) {
                          final kind = _ctrl.dayKindFor(date);
                          return _buildCalendarDay(context, date, kind);
                        },
                        todayBuilder: (context, date, _) {
                          final kind = _ctrl.dayKindFor(date);
                          return _buildCalendarDay(context, date, kind,
                              isToday: true);
                        },
                        selectedBuilder: (context, date, _) {
                          final kind = _ctrl.dayKindFor(date);
                          return _buildCalendarDay(context, date, kind,
                              isSelected: true);
                        },
                      ),
                    ),

                    const SizedBox(height: 8),

                    // ── Feed | Leaderboard ────────────────────────────────────
                    // Directly beneath the calendar: a switch between the
                    // buddy feed (the default on every launch) and the RE
                    // Points leaderboard. Both own their state and networking
                    // (lib/home/home_community_section.dart); nothing about
                    // either lives in this page.
                    //
                    // The feed is the Buddy Hub's feed — the same
                    // BuddyFeedView, repository, paging and cached cards —
                    // paging from this page's scroll controller. It is always
                    // the SIGNED-IN account's feed; when a coach is viewing an
                    // athlete the section says so.
                    HomeCommunitySection(
                      key: _communityKey,
                      controller: _community,
                      scrollController: _homeScrollCtrl,
                      actingAsOtherAccount:
                          !context.watch<UserContext>().isActingAsSelf,
                      onOpenProfile: (String uid) =>
                          Navigator.of(context).push(MaterialPageRoute<void>(
                        builder: (_) =>
                            ProfileScreen(viewedUid: uid, readOnly: true),
                      )),
                      onOpenHistoricalProfile: (String uid, String month) =>
                          Navigator.of(context).push(MaterialPageRoute<void>(
                        builder: (_) => ProfileScreen(
                          viewedUid: uid,
                          readOnly: true,
                          initialHistoryMonth: month,
                        ),
                      )),
                      onOpenPost: (FeedItem item) => unawaited(openFeedPost(
                        context,
                        item,
                        viewerUid:
                            UserContext.of(context, listen: false).actorUid,
                      )),
                    ),
                  ],
                ),
              ),
        ),
      ),
    );
  }
}

// ── Calendar colour tokens ─────────────────────────────────────────────────────
// GoodLift's AppTheme defines four user-configurable colour slots:
//   primary    (chrome/scaffold)
//   secondary  (active/selected)
//   tertiary   (accent / training-day planned indicator)
//   quaternary (completed/success — via GoodLiftColors ThemeExtension)
class _HomeV2CalendarColors {
  const _HomeV2CalendarColors({
    required this.planned,
    required this.completed,
  });

  /// Training-day planned indicator — user's theme accent (colorScheme.tertiary).
  final Color planned;

  /// Workout completed indicator — user's quaternary colour from [GoodLiftColors]
  /// ThemeExtension; falls back to [AppTheme.defaultQuaternary] if the extension
  /// is somehow absent (should not happen in normal app builds).
  final Color completed;

  static _HomeV2CalendarColors of(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final gl = Theme.of(context).extension<GoodLiftColors>();
    return _HomeV2CalendarColors(
      planned: cs.tertiary,
      completed: gl?.quaternary ?? AppTheme.defaultQuaternary,
    );
  }
}

// ── Split-circle painter ───────────────────────────────────────────────────────
// Draws a circle border split into top and bottom halves with separate colours.
// Top half  = completed state colour (quaternary).
// Bottom half = planned state colour (tertiary).
//
// Flutter canvas angle convention: 0 = 3-o'clock, angles increase CLOCKWISE
// because the y-axis points downward.
//   Top half    = 9-o'clock → CW through 12-o'clock → 3-o'clock
//                 startAngle=π, sweepAngle=+π
//   Bottom half = 3-o'clock → CW through 6-o'clock  → 9-o'clock
//                 startAngle=0, sweepAngle=+π
class _SplitCirclePainter extends CustomPainter {
  final Color topColor;
  final Color bottomColor;

  const _SplitCirclePainter({
    required this.topColor,
    required this.bottomColor,
  });

  static const double _stroke = 2.0;

  @override
  void paint(Canvas canvas, Size size) {
    final center = Offset(size.width / 2, size.height / 2);
    final radius = math.min(size.width, size.height) / 2 - _stroke / 2;
    final rect = Rect.fromCircle(center: center, radius: radius);
    final paint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeCap = StrokeCap.butt
      ..strokeWidth = _stroke;

    // Top half: 9-o'clock clockwise through 12-o'clock to 3-o'clock.
    paint.color = topColor;
    canvas.drawArc(rect, math.pi, math.pi, false, paint);

    // Bottom half: 3-o'clock clockwise through 6-o'clock to 9-o'clock.
    paint.color = bottomColor;
    canvas.drawArc(rect, 0, math.pi, false, paint);
  }

  @override
  bool shouldRepaint(_SplitCirclePainter old) =>
      old.topColor != topColor || old.bottomColor != bottomColor;
}

// ── Glowing cue wrapper ────────────────────────────────────────────────────────
// Wraps a Quick Access card with an animated colour-cycling glow border and a
// small label above it. Renders the child unchanged when active is false.
class _GlowingCueWrapper extends StatefulWidget {
  final bool active;
  final String label;
  final Widget child;
  const _GlowingCueWrapper({
    required this.active,
    required this.label,
    required this.child,
  });

  @override
  State<_GlowingCueWrapper> createState() => _GlowingCueWrapperState();
}

class _GlowingCueWrapperState extends State<_GlowingCueWrapper>
    with TickerProviderStateMixin {
  late final AnimationController _ctrl;
  late final AnimationController _nudgeCtrl;
  late final Animation<double> _nudgeAnim;
  Timer? _nudgeTimer;

  @override
  void initState() {
    super.initState();
    _ctrl = AnimationController(
      vsync: this,
      duration: const Duration(seconds: 2),
    )..repeat(reverse: true);

    _nudgeCtrl = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 400),
    );
    _nudgeAnim = TweenSequence<double>([
      TweenSequenceItem(
        tween: Tween(begin: 0.0, end: -4.0)
            .chain(CurveTween(curve: Curves.easeOut)),
        weight: 50,
      ),
      TweenSequenceItem(
        tween: Tween(begin: -4.0, end: 0.0)
            .chain(CurveTween(curve: Curves.easeIn)),
        weight: 50,
      ),
    ]).animate(_nudgeCtrl);

    Future.delayed(const Duration(milliseconds: 600), () {
      if (mounted) _nudgeCtrl.forward(from: 0);
    });
    _nudgeTimer = Timer.periodic(const Duration(milliseconds: 1500), (_) {
      if (mounted) _nudgeCtrl.forward(from: 0);
    });
  }

  @override
  void dispose() {
    _nudgeTimer?.cancel();
    _ctrl.dispose();
    _nudgeCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (!widget.active) return widget.child;

    final cs = Theme.of(context).colorScheme;
    return AnimatedBuilder(
      animation: _ctrl,
      builder: (_, __) {
        final color = Color.lerp(cs.secondary, cs.tertiary, _ctrl.value)!;
        return Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            AnimatedBuilder(
              animation: _nudgeAnim,
              builder: (_, child) => Transform.translate(
                offset: Offset(0, _nudgeAnim.value),
                child: child,
              ),
              child: Text(
                widget.label,
                style: TextStyle(
                  fontSize: 10,
                  fontWeight: FontWeight.w600,
                  color: color.withValues(alpha: 0.9),
                ),
              ),
            ),
            const SizedBox(height: 2),
            DecoratedBox(
              decoration: BoxDecoration(
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: color, width: 1.5),
                boxShadow: [
                  BoxShadow(
                    color: color.withValues(alpha: 0.4),
                    blurRadius: 8,
                    spreadRadius: 1,
                  ),
                ],
              ),
              child: widget.child,
            ),
          ],
        );
      },
    );
  }
}

/// One Quick Access card (Home). Public so the widget tests render the real
/// card at [HomeScreen2.kQuickAccessCardHeight].
class HomeQuickAccessCard extends StatelessWidget {
  const HomeQuickAccessCard({
    super.key,
    required this.icon,
    required this.label,
    required this.onTap,
    this.iconColor,
    this.iconWidget,
  });

  final IconData icon;
  final String label;
  final VoidCallback onTap;
  final Color? iconColor;
  final Widget? iconWidget;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: _HomeScreen2State.kFeatureCardWidth,
      height: HomeScreen2.kQuickAccessCardHeight,
      child: GestureDetector(
        onTap: onTap,
        child: Card(
          shape:
              RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
          child: Padding(
            padding: const EdgeInsets.all(12),
            child: Stack(
              children: [
                Positioned(
                  top: 0,
                  left: 0,
                  child: iconWidget ??
                      Icon(icon,
                          size: 44,
                          color: iconColor ??
                              Theme.of(context).colorScheme.secondary),
                ),
                Positioned(
                  bottom: 0,
                  right: 0,
                  left: 44,
                  child: Text(
                    label,
                    textAlign: TextAlign.center,
                    style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                          height: 1.3,
                          fontWeight: FontWeight.bold,
                        ),
                    maxLines: 3,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
